/**
 * Centralized Model Registry — single source of truth for all model metadata.
 *
 * Every model definition lives here. All other files derive from this registry.
 * To add a model: add one entry to MODELS[]. Everything else auto-generates.
 */

import type { EngineType } from './types.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export type ProviderName = 'anthropic' | 'openai' | 'google' | 'cursor' | 'xai' | 'custom';

export interface ModelPricing {
  input: number; // per 1M tokens
  output: number;
  cached?: number;
}

export interface ModelDef {
  /** Canonical model ID, e.g. 'claude-opus-4-6' */
  id: string;
  /** Which CLI engine to use */
  engine: EngineType;
  /** Upstream provider for API routing */
  provider: ProviderName;
  /** Token pricing */
  pricing: ModelPricing;
  /** Short aliases that resolve to this model */
  aliases?: string[];
  /** Whether to expose in /v1/models (default: true) */
  listed?: boolean;
  /** Context window size in tokens */
  contextWindow?: number;
}

// ─── Model Definitions ───────────────────────────────────────────────────────

const MODELS: ModelDef[] = [
  // ── Anthropic ──────────────────────────────────────────────────────────
  // The Fable tier sits above Opus, with a full 1M-token context at standard
  // pricing (no long-context surcharge): $8/$40 per Mtok for 5.2, $10/$50 for
  // 5 and 5.1. Mythos is the same model at the same price under limited
  // availability, so each generation is registered in both spellings — an
  // unregistered id does not fail, it prices at the family default.
  //
  // Cache reads are where the generations differ. A cache hit is 0.1x base
  // input on most Claude models, but 0.025x on Fable/Mythos 5.1 and 5.2 —
  // $0.25 and $0.20 per Mtok — and 0.05x on Opus and Sonnet 5.5 and 5.6. Deriving
  // it from the input rate would over-report the 0.025x ones by 4x. Cache
  // *writes* keep the usual 1.25x / 2x multipliers, which is why only the read
  // is stored here.
  //
  // The `fable` alias points at 5.2 because that is what the CLI's own `fable`
  // resolves to — verified against 2.1.321 by reading `modelUsage` back from a
  // real turn, not inferred from the release note. (A Claude apps gateway
  // session may still resolve `fable` to an older Fable while gateways catch
  // up; that is the gateway's mapping, not this registry's.)
  {
    id: 'claude-fable-5-2',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 8, output: 40, cached: 0.2 },
    aliases: ['fable'],
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-mythos-5-2',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 8, output: 40, cached: 0.2 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-fable-5-1',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 10, output: 50, cached: 0.25 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-mythos-5-1',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 10, output: 50, cached: 0.25 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-fable-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 10, output: 50, cached: 1 },
    contextWindow: 1_000_000,
  },
  // Opus pricing was flat across 4.6 through 5 — input:5 / output:25 / cached:0.5
  // — and Opus 5.5 breaks that: it is cheaper per token (4/20) and its cache
  // reads are 5% of input rather than the usual 10%, so 0.20 rather than 0.40.
  // Every Opus has a 1M-token context window. Fast mode bills at 2× the standard
  // rate, but it's a human-interactive `/fast` toggle the CLI never enables in
  // our headless spawn path, so we model the standard rate only.
  // The `opus` alias moves with the CLI's own: 2.1.280 made Opus 5.5 the default
  // Opus and 2.1.354 made it Opus 5.6, at the same price (`--model opus` ran
  // `claude-opus-5-6`, measured on 2.1.354). An alias left behind prices every
  // alias session — the autoloop Planner, the ultraplan default — as a model it
  // does not run, which is the number `maxBudgetUsd` gates on.
  {
    id: 'claude-opus-5-6',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 4, output: 20, cached: 0.2 },
    aliases: ['opus'],
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-5-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 4, output: 20, cached: 0.2 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 5, output: 25, cached: 0.5 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-4-8',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 5, output: 25, cached: 0.5 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-4-7',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 5, output: 25, cached: 0.5 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-4-6',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 5, output: 25, cached: 0.5 },
    contextWindow: 1_000_000,
  },
  // Sonnet 5.6 is the model `--model sonnet` resolves to since CLI 2.1.354
  // (measured), so the `sonnet` alias moved to it from Sonnet 5.5. Both are
  // $2/$10 per Mtok like Sonnet 5, 1M-token context, but a cache hit is 0.05×
  // input ($0.10), not the usual 0.1×, as on Opus 5.5 and 5.6.
  {
    id: 'claude-sonnet-5-6',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 2, output: 10, cached: 0.1 },
    aliases: ['sonnet'],
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-sonnet-5-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 2, output: 10, cached: 0.1 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-mythos-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 10, output: 50, cached: 1 },
    contextWindow: 1_000_000,
  },
  // Sonnet 5 was the Claude Code default from CLI 2.1.197. Native 1M-token
  // context. $2/$10 per Mtok, cached read 0.1× input.
  //
  // This entry used to carry $3/$15 deliberately: $2/$10 was announced as
  // introductory pricing through 2026-08-31, and pricing the scheduled rate kept
  // estimates from under-reporting. Anthropic has since made $2/$10 the standard
  // price and cancelled the September increase, so the old reasoning now
  // over-reports every Sonnet turn by 50% — including against `maxBudgetUsd`,
  // which trips on these numbers. Price what the vendor charges today; a
  // scheduled change is not a fact until it happens.
  {
    id: 'claude-sonnet-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 2, output: 10, cached: 0.2 },
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-sonnet-4-6',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 3, output: 15, cached: 0.3 },
    contextWindow: 1_000_000,
  },
  // The 4.5 generation is legacy but still served, and it predates the 1M
  // window — registering it is what keeps contextPercent from measuring a 200K
  // model against a 1M denominator.
  {
    id: 'claude-sonnet-4-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 3, output: 15, cached: 0.3 },
    contextWindow: 200_000,
  },
  // Retired at Anthropic; the unified Grok CLI lists it on a Cursor account and reports no cost.
  {
    id: 'claude-sonnet-4',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 3, output: 15, cached: 0.3 },
    listed: false,
    contextWindow: 200_000,
  },
  {
    id: 'claude-opus-4-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 5, output: 25, cached: 0.5 },
    contextWindow: 200_000,
  },
  // Haiku 5.5 (2026-10-07) is what `--model haiku` resolves to in CLI 2.1.295
  // (verified against the binary), so the `haiku` alias moved to it. 1M-token
  // context. Priced by prompt length: $0.10/$0.50 per Mtok (cache hit $0.01) for
  // a prompt up to 100K tokens, $0.50/$2.50 ($0.05) above. The registry is
  // single-tier, so this is the lower tier; Claude Code reports its own cost,
  // which is what the ledger and `maxBudgetUsd` use for Claude sessions.
  {
    id: 'claude-haiku-5-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 0.1, output: 0.5, cached: 0.01 },
    aliases: ['haiku'],
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-haiku-4-5',
    engine: 'claude',
    provider: 'anthropic',
    pricing: { input: 1, output: 5, cached: 0.1 },
    contextWindow: 200_000,
  },

  // ── OpenAI GPT-5.5 ────────────────────────────────────────────────────
  // Default Codex model. OpenAI's published standard pricing is $5/$30 per Mtok
  // (cached 0.5) with a 1,050,000-token context. A long-context price tier
  // applies above 272K tokens that we don't model separately (single-tier
  // pricing, as with every entry here).
  {
    id: 'gpt-5.5',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 5, output: 30, cached: 0.5 },
    contextWindow: 1_050_000,
  },
  // Deprecated by OpenAI, still in the unified Grok CLI's model list (2.0.25): priced from OpenAI's table, so a
  // turn on one through that CLI, which reports no cost, is not priced at Composer 2.5's rate.
  {
    id: 'gpt-5.1',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1.25, output: 10, cached: 0.125 },
    listed: false,
    contextWindow: 400_000,
  },
  {
    id: 'gpt-5.3-codex',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1.75, output: 14, cached: 0.175 },
    listed: false,
    contextWindow: 400_000,
  },

  // ── OpenAI GPT-5.6 (limited preview) ──────────────────────────────────
  // Three-tier family, API + Codex only (NOT served to ChatGPT-account Codex
  // auth — verified empirically: the API 400s with "not supported when using
  // Codex with a ChatGPT account", so we keep gpt-5.5 as the Codex default).
  // Ids, pricing and context windows from OpenAI's model docs: all three tiers
  // share a 1,050,000 window and 128K max output. Note the Codex CLI ships a
  // model config listing 272,000 for these ids — that is the CLI's own cap
  // (272K is also the price-tier breakpoint), NOT the model's window, so it is
  // deliberately not mirrored here.
  // Bare `gpt-5.6` IS documented and codex offers it, so it is registered.
  // Unregistered it fell back to Sonnet pricing and a 200K window, which
  // over-reported contextPercent by 5.25x.
  //
  // All three tiers were repriced downward after launch (Sol's reduction is
  // promotional, held at least through 2026-11-21). The rates below are the
  // current published ones, cross-checked against both the pricing table and
  // each model's own docs page. The launch rates this file used to carry —
  // 5/0.5/30, 2.5/0.25/15, 1/0.1/6 — over-reported Luna's cost by 5x.
  //
  // Deliberately unregistered: `gpt-5.6-pro` is in the codex binary but has no
  // docs page and no pricing-table row, so registering it would mean inventing
  // numbers. `gpt-5.6-cyber` is the reverse — documented (400K window,
  // 12.5/1.25/75) but absent from the codex binary, so no engine here can
  // select it.
  {
    // Priced as Sol, which OpenAI's table lists in its place.
    id: 'gpt-5.6',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 5, output: 30, cached: 0.5 },
    contextWindow: 1_050_000,
  },
  {
    // OpenAI's standard short-context rates, raised from $4/$20 (cached $0.40) by 2026-12-02.
    id: 'gpt-5.6-sol',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 5, output: 30, cached: 0.5 },
    contextWindow: 1_050_000,
  },
  {
    id: 'gpt-5.6-terra',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 12, cached: 0.2 },
    contextWindow: 1_050_000,
  },
  {
    id: 'gpt-5.6-luna',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 0.2, output: 1.2, cached: 0.02 },
    contextWindow: 1_050_000,
  },

  // ── OpenAI GPT-6 ──────────────────────────────────────────────────────
  // New flagship generation. Absent from codex 0.153.0 and present in 0.153.2,
  // which is why the sweep baselines on upstream rather than on whatever is
  // installed — the older binary would have hidden it for another week.
  {
    id: 'gpt-6-astra',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 10, output: 50, cached: 1 },
    contextWindow: 1_050_000,
  },

  // Codex 0.156.1 added both to the model picker, and recommends Luna when a
  // rate limit forces a switch. Same 1.05M window as the rest of the generation;
  // Luna is the cheap tier, two orders of magnitude under Astra on input.
  {
    id: 'gpt-6-sol',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 10, cached: 0.2 },
    contextWindow: 1_050_000,
  },
  // Codex 0.159.3 added GPT-6.1 Sol. Same list price as GPT-6 Sol, but its cache
  // reads are 5% of input rather than 10%, the same change Opus 5.5 made.
  {
    id: 'gpt-6.1-sol',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 10, cached: 0.1 },
    contextWindow: 1_050_000,
  },
  // Codex 0.166.0 lists GPT-6.1 Terra, at half of Sol's list price throughout.
  {
    id: 'gpt-6.1-terra',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1, output: 5, cached: 0.05 },
    contextWindow: 1_050_000,
  },
  {
    id: 'gpt-6-luna',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 0.1, output: 0.5, cached: 0.01 },
    contextWindow: 1_050_000,
  },
  // Codex 0.169.1 lists both GPT-6.2 models first in its picker. Sol keeps
  // GPT-6.1 Sol's price; Astra is cheaper than GPT-6 Astra throughout, with
  // cache reads at 5% of input. Above 272K input tokens OpenAI doubles input
  // and cache rates and charges 1.5x output; the registry holds the base tier.
  {
    id: 'gpt-6.2-astra',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 8, output: 40, cached: 0.4 },
    contextWindow: 1_050_000,
  },
  {
    id: 'gpt-6.2-sol',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 10, cached: 0.1 },
    contextWindow: 1_050_000,
  },
  // Codex 0.177.1 makes GPT-6.3 Astra its default model. OpenAI lists it at GPT-6.2
  // Astra's price, with the same long-context tier above 272K input tokens.
  {
    id: 'gpt-6.3-astra',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 8, output: 40, cached: 0.4 },
    contextWindow: 1_050_000,
  },

  // ── OpenAI GPT-5.2 ────────────────────────────────────────────────────
  // Previous-generation frontier model, still selectable in the Codex model
  // list. Registered so `--model gpt-5.2` is priced as itself rather than
  // falling through to the family default, which put it at a 200K window
  // (against a real 400K) and Sonnet rates.
  {
    id: 'gpt-5.2',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1.75, output: 14, cached: 0.175 },
    contextWindow: 400_000,
  },

  // ── OpenAI GPT-5.4 ────────────────────────────────────────────────────
  {
    id: 'gpt-5.4',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2.5, output: 15, cached: 0.25 },
    contextWindow: 1_050_000,
  },
  {
    id: 'gpt-5.4-mini',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 0.75, output: 4.5, cached: 0.075 },
    contextWindow: 400_000,
  },
  {
    id: 'gpt-5.4-nano',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 0.2, output: 1.25, cached: 0.02 },
    contextWindow: 400_000,
  },

  // ── OpenAI Reasoning ───────────────────────────────────────────────────
  // Standard-tier rates. OpenAI's pricing page publishes four tiers per model
  // (Standard, Batch, Flex, Fast) in identically shaped tables, and o4-mini sat
  // here at 0.55/2.2 — the Batch and Flex number, exactly half of Standard —
  // understating its cost by 2x until the sweep started diffing this file
  // against the published table. Read the Standard table, not whichever one the
  // eye lands on.
  // Past their shutdown date at OpenAI: not offered, priced for the turns already on record.
  {
    id: 'o3',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 8, cached: 0.5 },
    contextWindow: 200_000,
    listed: false,
  },
  {
    id: 'o4-mini',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1.1, output: 4.4, cached: 0.275 },
    contextWindow: 200_000,
    listed: false,
  },
  {
    id: 'codex-mini-latest',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 1.5, output: 6 },
    contextWindow: 200_000,
    listed: false,
  },

  // ── Google Gemini 3.x ──────────────────────────────────────────────────
  {
    id: 'gemini-3.1-pro-preview',
    engine: 'gemini',
    provider: 'google',
    pricing: { input: 2, output: 12 },
    aliases: ['gemini-pro'],
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3-flash-preview',
    engine: 'gemini',
    provider: 'google',
    pricing: { input: 0.5, output: 3 },
    aliases: ['gemini-flash'],
    contextWindow: 1_000_000,
  },

  // ── Google Antigravity (agy) ───────────────────────────────────────────
  // Antigravity CLI is Gemini CLI's successor (consumer Gemini CLI stopped
  // serving 2026-06-18). Consumer agy auth is subscription-based with no
  // per-token billing; pricing here mirrors Gemini API list rates so costUsd
  // approximates equivalent API value — use overrideModelPricing() to zero it
  // out for subscription accounting. Token counts come from the stream-json
  // `result` event when it carries usage and fall back to estimateTokens()
  // otherwise; the run ledger flags which of the two a turn used.
  //
  // Slugs verified against agy 1.1.25 (`agy models`), which lists ONLY
  // effort-qualified names (gemini-3.8-flash-high, gemini-3.1-pro-low, …).
  // 1.1.25 dropped gemini-3.5-flash from that list and added 3.8: a session
  // asking for 3.5 now gets `status: ERROR` with no message, so the
  // `agy-flash` alias and the engine default both moved to 3.8. The 3.5 entry
  // stays registered because it is still a real API model id with a real price;
  // it is simply no longer reachable through this engine.
  // The base slugs registered below are the halves agy composes with
  // `--effort`, which PersistentAgySession always supplies — passing a base
  // slug without one is a hard CLI error, not a silent fallback. Tiers are not
  // uniform: gemini-3.1-pro has low/high only. agy also accepts qualified slugs
  // directly, which the agy session prices as their base model; the Claude and
  // GPT-OSS models it proxies pass through unregistered at the engine default.
  //
  // Every Flash tier agy offers is registered, not just the one this engine
  // defaults to. An unregistered tier does not fail — it falls through to the
  // family default, which meant `gemini-3.7-flash` (the newest, and what a
  // caller naming a model is most likely to ask for) was measured against a
  // 200K window instead of 1M and priced at Sonnet rates.
  //
  // Prices are the Gemini API paid-tier list rates for the same models. The three
  // newest Flash tiers are $0.75/$3.75 today and are scheduled to double on
  // 2027-01-01; the scheduled number is deliberately NOT priced, because a
  // future rate is not what a turn run today costs. Gemini 4 Argon and Carbon
  // doubled on 2026-12-01, from $2/$10 (cached $0.10) to $4/$20 (cached $0.20).
  //
  // Gemini 4 (agy 1.5.8, `agy models` on 1.5.9): Carbon is the strongest
  // reasoning model, offered with a GEMINI_API_KEY and on sign-ins whose plan
  // includes it; Argon is the efficient Pro-class model, so `agy-pro` names it
  // first. Since 2026-12-01 a subscription sign-in lists neither Argon nor
  // Gemini 3.8 Flash (agy refuses them as an invalid model selection), so each
  // alias runs on the first model of its AGY_ALIAS_CHAINS entry the sign-in
  // lists; Hydrogen
  // is the general-purpose fast model and the only one with an `xhigh` tier.
  // gemini-3.1-pro left agy's list in the same release — agy now refuses it as
  // an unknown model — and stays registered only as a real API model with a
  // real price.
  // Gemini 4 Neon (agy 1.5.12 with a GEMINI_API_KEY, 1.5.13 also with ADC; on
  // 1.5.20 a subscription sign-in lists it too, 2026-11-30): $3/$15, cached
  // $0.15, 1M, no dated change announced. Not every sign-in's plan offers it,
  // so `agy-pro` stays on Argon.
  // Gemini Helium (agy 1.6.1 lists gemini-helium-{low,medium,high,xhigh}; the unified Grok CLI lists it too):
  // $1.50/$7.50, cached $0.075, one rate at every prompt length, a 1,048,576-token context. Its id carries no
  // "4", so the Gemini 4 cache-write change of 2027-01-12 is not read onto it.
  {
    id: 'gemini-helium',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 1.5, output: 7.5, cached: 0.075 },
    contextWindow: 1_048_576,
  },
  {
    id: 'gemini-4-neon',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 3, output: 15, cached: 0.15 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-4-carbon',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 4, output: 20, cached: 0.2 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-4-argon',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 4, output: 20, cached: 0.2 },
    aliases: ['agy-pro'],
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-4-hydrogen',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 1.5, output: 7.5, cached: 0.075 },
    contextWindow: 1_000_000,
  },
  // Orchestrators (`agy models` on 1.5.19: gemini-pro-orchestrator, -neon, -argon) plan on one model and
  // execute on another, both of agy's choosing, and take no effort tier. Measured on 1.5.19: each variant
  // planned on gemini-4-neon-high and executed on gemini-4-hydrogen-high, whatever its label names. The agy
  // session prices an orchestrator turn request by request from the conversation's transcript; these rates
  // (Neon's, the planner's and the higher of the two) price only what the transcript does not account for.
  {
    id: 'gemini-pro-orchestrator',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 3, output: 15, cached: 0.15 },
    aliases: ['agy-orchestrator'],
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 3, output: 15, cached: 0.15 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-pro-orchestrator-argon',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 3, output: 15, cached: 0.15 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.8-flash',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 0.75, output: 3.75, cached: 0.075 },
    aliases: ['agy-flash'],
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.7-flash',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 0.75, output: 3.75 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.6-flash',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 0.75, output: 3.75, cached: 0.075 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.5-flash',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 1.5, output: 9 },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.1-pro',
    engine: 'agy',
    provider: 'google',
    pricing: { input: 2, output: 12, cached: 0.2 },
    contextWindow: 1_000_000,
  },

  // ── Google Gemini 2.5 (stable) ─────────────────────────────────────────
  {
    id: 'gemini-2.5-pro',
    engine: 'gemini',
    provider: 'google',
    pricing: { input: 1.25, output: 10, cached: 0.315 },
    listed: false,
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-2.5-flash',
    engine: 'gemini',
    provider: 'google',
    pricing: { input: 0.15, output: 0.6, cached: 0.0375 },
    listed: false,
    contextWindow: 1_000_000,
  },

  // ── xAI Grok Build ─────────────────────────────────────────────────────
  // Registered for the context window and the informational cost breakdown only:
  // PersistentGrokSession takes `total_cost_usd` straight from the CLI, so these
  // rates never decide what a turn cost. That also makes grok's two-tier pricing
  // a non-issue — $2/$0.50/$6 below a 200K prompt and $4/$1/$12 at or above it,
  // charged across the whole request. We register the base tier, as with every
  // other long-context tier in this file; the engine bills the right one itself.
  // Grok 5 Beta, for the accounts xAI gave access: half its list price during the beta, which is what a turn
  // costs now, and double from a 256K prompt. `grok` stays on the model every account has.
  {
    id: 'grok-5-beta',
    engine: 'grok',
    provider: 'xai',
    pricing: { input: 1, output: 3, cached: 0.1 },
    contextWindow: 576_000,
  },
  // Verified against docs.x.ai/docs/models.md and `grok models`: 1.0.67 made
  // grok-4.7 the default and only selectable model, at grok-4.6's prices.
  {
    id: 'grok-4.7',
    engine: 'grok',
    provider: 'xai',
    pricing: { input: 2, output: 6, cached: 0.5 },
    aliases: ['grok'],
    contextWindow: 500_000,
  },
  {
    id: 'grok-4.6',
    engine: 'grok',
    provider: 'xai',
    pricing: { input: 2, output: 6, cached: 0.5 },
    contextWindow: 500_000,
  },
  // Selectable again on the unified Grok CLI (2.0.13), whose `grok models` lists
  // Cursor's catalog. docs.x.ai: $2/$6 like 4.6 and 4.7, cached input $0.30.
  {
    id: 'grok-4.5',
    engine: 'grok',
    provider: 'xai',
    pricing: { input: 2, output: 6, cached: 0.3 },
    contextWindow: 500_000,
  },

  // ── Cursor Composer ────────────────────────────────────────────────────
  // Cursor's own models, priced from cursor.com/docs/models (beyond the weekly
  // pool). Composer 2.5 is also the rate `auto` is priced at on the cursor engine.
  {
    id: 'composer-2.5',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.5, output: 2.5, cached: 0.2 },
    contextWindow: 200_000,
  },
  {
    id: 'composer-2.5-fast',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 3, output: 15, cached: 0.5 },
    contextWindow: 200_000,
  },
  {
    id: 'composer-2',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.5, output: 2.5 },
    contextWindow: 200_000,
  },
  {
    id: 'composer-2-fast',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 1.5, output: 7.5 },
    contextWindow: 200_000,
  },
  {
    id: 'composer-1.5',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 3.5, output: 17.5 },
    listed: false,
    contextWindow: 200_000,
  },
  // Meta's Muse Spark 1.3, in the unified Grok CLI's model list (2.0.21) and among the older models of its
  // price list (docs.grok.com/build/agents-window/models-and-pricing). That build reports no cost, so a turn
  // on it is priced from these rates; unregistered it was priced at Composer 2.5's, under half of them. No
  // context window is published.
  {
    id: 'muse-spark-1.3',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 1.25, output: 4.25, cached: 0.15 },
  },
  // The rest of the unified Grok CLI's model list (2.0.25) that no other table here prices, at the rates of its
  // price list (docs.grok.com/build/agents-window/models-and-pricing, most under its older models). No context
  // window is published for them.
  // Meta's Muse Wonder (its price list names no version).
  {
    id: 'muse-wonder-1.0',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 4, output: 20, cached: 0.2 },
  },
  // Meta's Muse Ember 1.1, free.
  {
    id: 'muse-ember-1.1',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0, output: 0, cached: 0 },
  },
  // Amazon's Ergo, on the current price list, which gives no price for a cache write.
  {
    id: 'aws-bedrock-ergo-1-0',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 1.1, output: 3.3, cached: 0.033 },
  },
  // Google's Gemini 3 Flash, among its older models.
  {
    id: 'gemini-3-flash',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.5, output: 3, cached: 0.05 },
  },
  // Moonshot's Kimi K3.
  {
    id: 'kimi-k3',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 3, output: 15, cached: 0.3 },
  },
  // Moonshot's Kimi K2.7 Code.
  {
    id: 'kimi-k2.7-code',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.95, output: 4, cached: 0.19 },
  },
  // Z.ai's GLM 5.2.
  {
    id: 'glm-5.2',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 1.4, output: 4.4, cached: 0.26 },
  },
  // Z.ai's GLM 5.3.
  {
    id: 'glm-5p3',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 1.4, output: 4.4, cached: 0.26 },
  },
  // Z.ai's GLM 5.3 Flash.
  {
    id: 'glm-5p3-flash',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.15, output: 0.5, cached: 0.029 },
  },
  // DeepSeek V4.1 Flash 1017.
  {
    id: 'deepseek-v41-flash-1017',
    engine: 'cursor',
    provider: 'cursor',
    pricing: { input: 0.3, output: 1.2, cached: 0.006 },
  },

  // ── Legacy (backward compat) ───────────────────────────────────────────
  {
    id: 'gpt-4o',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2.5, output: 10, cached: 1.25 },
    listed: false,
    contextWindow: 128_000,
  },
  // Priced by OpenAI and reachable from Codex under API-key auth, but unregistered
  // until the sweep's missing-model check first actually ran — it had been
  // scanning nothing — and named it. Unregistered it priced as the Sonnet
  // fallback with a 200K window instead of its own ~1M.
  {
    id: 'gpt-4.1',
    engine: 'codex',
    provider: 'openai',
    pricing: { input: 2, output: 8, cached: 0.5 },
    listed: false,
    contextWindow: 1_047_576,
  },
];

// ─── Derived Lookup Tables (generated once at import time) ───────────────────

/** id → ModelDef */
const _byId = new Map<string, ModelDef>();
/** alias → ModelDef */
const _byAlias = new Map<string, ModelDef>();

for (const m of MODELS) {
  _byId.set(m.id, m);
  if (m.aliases) {
    for (const a of m.aliases) _byAlias.set(a, m);
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** Resolve a model string (id or alias) to its full definition. Returns undefined for unknown models. */
export function lookupModel(idOrAlias: string): ModelDef | undefined {
  return _byId.get(idOrAlias) || _byAlias.get(idOrAlias);
}

/**
 * The models each agy alias can run on, in order: the first one the session's sign-in lists in `agy models`.
 * Which models a sign-in offers depends on it: a GEMINI_API_KEY lists Gemini 4 Argon and Gemini 3.8 Flash, a
 * subscription sign-in neither since 2026-12-01. The first model of each chain is the one the alias resolves to
 * where no model list is read.
 */
export const AGY_ALIAS_CHAINS: Readonly<Record<string, readonly string[]>> = {
  'agy-pro': ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon'],
  'agy-flash': ['gemini-3.8-flash', 'gemini-4-hydrogen'],
};

/** Resolve alias → canonical id. Returns the input unchanged if not an alias. */
export function resolveAlias(alias: string): string {
  const m = _byAlias.get(alias);
  return m ? m.id : alias;
}

/** Resolve model string to engine + canonical model. Pattern fallback for unknown models. */
export function resolveEngineAndModel(model: string): { engine: EngineType; model: string } {
  // The `agy/` vendor prefix pins the Antigravity engine (mirroring the strip
  // lists in resolveProvider/getContextWindow/getModelPricing). It must win
  // over both the registry and the pattern heuristics: agy proxies Claude and
  // GPT-OSS models that are registered to other engines, and a bare
  // `gemini-*` heuristic would route `agy/gemini-3.5-flash` to the gemini
  // engine — the opposite of the prefix's intent. Other vendor prefixes are
  // deliberately NOT stripped here: prefixed strings fall through to the
  // claude engine, which proxies them to the gateway.
  if (model.startsWith('agy/')) {
    return { engine: 'agy', model: resolveAlias(model.slice('agy/'.length)) };
  }

  // 1. Exact match (id or alias)
  const known = lookupModel(model);
  if (known) return { engine: known.engine, model: known.id };

  // 2. agy's own forms, which the `gemini` pattern below would send to the legacy Gemini CLI: a model URL
  // (`gemini-api://…`, agy's custom models) and a registered agy model with its effort in the slug, as
  // `agy models` lists them (`gemini-4-neon-high`).
  if (model.startsWith('gemini-api://')) return { engine: 'agy', model };
  const tierless = model.replace(/-(?:low|medium|high|xhigh|max)$/, '');
  if (tierless !== model && lookupModel(tierless)?.engine === 'agy') return { engine: 'agy', model };

  // 3. Pattern-based fallback for unknown models
  if (model.startsWith('gemini') || model.includes('gemini')) return { engine: 'gemini', model };
  if (model.startsWith('gpt') || model.startsWith('o3') || model.startsWith('o4') || model.startsWith('codex'))
    return { engine: 'codex', model };
  if (model.startsWith('composer') || model.startsWith('cursor') || model === 'auto')
    return { engine: 'cursor', model };
  if (model.startsWith('grok')) return { engine: 'grok', model };

  // 4. Default: claude engine passthrough
  return { engine: 'claude', model };
}

/** Resolve model string to provider + API model name. Used by proxy handler. */
export function resolveProvider(model: string): { provider: ProviderName; apiModel: string } {
  // Strip vendor prefixes
  let clean = model;
  for (const prefix of [
    'anthropic/',
    'openai/',
    'openai-codex/',
    'gemini/',
    'google/',
    'agy/',
    'cursor/',
    'grok/',
    'xai/',
  ]) {
    if (clean.startsWith(prefix)) {
      clean = clean.slice(prefix.length);
      break;
    }
  }

  const known = lookupModel(clean);
  if (known) return { provider: known.provider, apiModel: known.id };

  // Pattern fallback
  const lower = clean.toLowerCase();
  if (
    lower.includes('claude') ||
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('haiku') ||
    lower.includes('fable') ||
    lower.includes('mythos')
  )
    return { provider: 'anthropic', apiModel: clean };
  if (lower.includes('gemini')) return { provider: 'google', apiModel: clean };
  if (
    lower.includes('gpt') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.startsWith('codex')
  )
    return { provider: 'openai', apiModel: clean };
  if (lower.startsWith('composer') || lower.startsWith('cursor')) return { provider: 'cursor', apiModel: clean };

  return { provider: 'openai', apiModel: clean };
}

/** Get context window size for a model. Returns 200k default for unknown models. */
/**
 * Claude Code names a 1M-context selection with a `[1m]` suffix (`claude-opus-5[1m]`,
 * `opus[1m]`) and reports it that way in its init event. The suffix selects a window,
 * not a different model, so lookups drop it.
 */
const ONE_M_SUFFIX = /\[1m\]$/i;
/** OpenCode 2's reasoning variant (`openai/gpt-5.5#high`): the model's price and window are the model's own. */
const VARIANT_SUFFIX = /#[^#/]*$/;

export function getContextWindow(model: string): number {
  return knownContextWindow(model) ?? 200_000;
}

/**
 * The context window of a model the registry knows, or of one whose `[1m]`
 * suffix names it; undefined for any other, where getContextWindow() assumes 200,000.
 */
export function knownContextWindow(model: string): number | undefined {
  const clean = model
    .replace(/^(anthropic|openai|openai-codex|google|gemini|agy|cursor|grok|xai)\//g, '')
    .replace(VARIANT_SUFFIX, '');
  const bare = resolveAlias(clean.replace(ONE_M_SUFFIX, ''));
  // agy names a model with its thinking effort (gemini-4-hydrogen-high), and a team tier's model with
  // `-tiered` (gemini-4-hydrogen-tiered-high): the window is the base model's.
  // Unfound, it fell back to 200,000 and a conversation at 19 % of a million read as 95 % full.
  const known = lookupModel(bare) ?? lookupModel(bare.replace(/-(low|medium|high|xhigh)$/, '').replace(/-tiered$/, ''));
  return ONE_M_SUFFIX.test(clean) ? Math.max(known?.contextWindow ?? 0, 1_000_000) : known?.contextWindow;
}

/**
 * Canonical key for the runtime pricing table: strip the vendor prefix, then
 * resolve aliases. Reads and writes MUST share this, or an override written as
 * `opus` never gets found by a session that resolved itself to `claude-opus-5`
 * (and vice versa).
 */
function pricingKey(model: string): string {
  return resolveAlias(
    model
      .replace(/^(anthropic|openai|openai-codex|google|gemini|agy|cursor|grok|xai)\//g, '')
      .replace(VARIANT_SUFFIX, '')
      .replace(ONE_M_SUFFIX, ''),
  );
}

/** Effective pricing for an already-canonical key: a runtime override wins over the registry. */
function effectivePricing(key: string): ModelPricing | undefined {
  return _pricingOverrides.get(key) ?? lookupModel(key)?.pricing;
}

/** Models already warned about: the warning is per name, not per priced turn or streamed update. */
const _warnedUnknown = new Set<string>();
function warnOnce(model: string, message: string): void {
  if (_warnedUnknown.has(model)) return;
  _warnedUnknown.add(model);
  console.warn(message);
}

/** A model's price from a runtime override or the registry; undefined when it has neither. */
export function knownModelPricing(model: string): ModelPricing | undefined {
  return effectivePricing(pricingKey(model));
}

/**
 * A model served by the caller's own gateway (`CLAWO_CLAUDE_GATEWAY`) is priced
 * only from the registry or `pricingOverrides`. Without either its cost is not
 * known, and is recorded as 0 rather than at another model's rate.
 */
export function gatewayModelPricing(model: string): ModelPricing {
  const known = knownModelPricing(model);
  if (known) return known;
  warnOnce(
    model,
    `[models] "${model}" has no price: its cost is recorded as 0. Set pricingOverrides to track what it costs.`,
  );
  return { input: 0, output: 0 };
}

/**
 * The model a fallback position names: the price of a model the registry cannot
 * price, the context window of a Claude session with no model, and the model of
 * an OpenAI-compatible request or an ACP session that names none. The current Sonnet.
 */
export const FALLBACK_MODEL = 'claude-sonnet-5-6';

/** Get pricing for a model. Falls back to FALLBACK_MODEL's pricing for unknown models. */
export function getModelPricing(model?: string, defaultModel = FALLBACK_MODEL): ModelPricing {
  // No model means "the engine default" — which still goes through the override
  // map, exactly like an explicit one. `||` and not `??`: an empty string is a
  // missing model, not a model named "", and callers do pass one (`session_start`
  // puts no minLength on `model`, and the config spread preserves it verbatim).
  const direct = effectivePricing(pricingKey(model || defaultModel));
  if (direct) return direct;
  if (model) warnOnce(model, `[models] Unknown model "${model}" — falling back to ${defaultModel} pricing`);
  return effectivePricing(pricingKey(defaultModel)) ?? { input: 0, output: 0 };
}

/**
 * Whether a runtime override was configured for this model, as opposed to the
 * price coming from the registry. Engines that keep their own pricing table need
 * this to tell "the user set 0" from "the registry had nothing", which the
 * returned rate cannot express: both are zero.
 */
export function hasPricingOverride(model?: string, defaultModel = FALLBACK_MODEL): boolean {
  return _pricingOverrides.has(pricingKey(model || defaultModel));
}

/**
 * Whether this model has a price of its own — a registry entry or a runtime
 * override — rather than the default model's, which getModelPricing() falls
 * back to. An engine with its own rate for models the registry cannot price
 * asks this, since the fallback rate is never zero and cannot be told apart.
 */
export function hasOwnPricing(model?: string): boolean {
  return !!model && effectivePricing(pricingKey(model)) !== undefined;
}

/** Mutable pricing table for runtime overrides (backward compat). */
const _pricingOverrides = new Map<string, ModelPricing>();

export function overrideModelPricing(overrides: Record<string, Partial<ModelPricing>>): void {
  for (const [model, pricing] of Object.entries(overrides)) {
    const key = pricingKey(model);
    const known = lookupModel(key);
    // There is no list price to merge onto, so the unspecified fields become 0
    // — free tokens. That is a legitimate idiom (subscription accounting) and a
    // very common typo, and the two are indistinguishable here, so say it out
    // loud instead of guessing a price no one registered.
    if (!known && (pricing.input === undefined || pricing.output === undefined))
      console.warn(
        `[models] Partial pricing override for unregistered model "${model}" — unspecified fields default to 0 (free), ` +
          `not to any model's list price. Give both input and output, or register the model.`,
      );
    const base = known?.pricing ?? { input: 0, output: 0 };
    _pricingOverrides.set(key, {
      input: pricing.input ?? base.input,
      output: pricing.output ?? base.output,
      cached: pricing.cached ?? base.cached,
    });
  }
}

/** Reset all pricing overrides (for testing). */
export function _resetPricingOverrides(): void {
  _pricingOverrides.clear();
}

/** Get /v1/models list — auto-generated from registry. */
export function getModelList(): { object: string; data: Array<{ id: string; object: string; owned_by: string }> } {
  const data = MODELS.filter((m) => m.listed !== false).map((m) => ({
    id: m.id,
    object: 'model' as const,
    owned_by: m.provider,
  }));
  return { object: 'list', data };
}

/** Get all model aliases as a Record (backward compat). */
export function getAliases(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const m of MODELS) {
    if (m.aliases) {
      for (const a of m.aliases) result[a] = m.id;
    }
  }
  return result;
}

/** Check if a model string is a Gemini model. */
export function isGeminiModel(model: string): boolean {
  return model.toLowerCase().includes('gemini');
}

/** Check if a model string is a Claude model. */
/**
 * `CLAWO_CLAUDE_GATEWAY=1`: the `claude` engine talks to an Anthropic-compatible
 * gateway of the caller's own (`ANTHROPIC_BASE_URL`, or a session's `baseUrl`)
 * that serves non-Claude models under their own names. Any model name then goes
 * to the CLI as given, and the built-in proxy — which exists to route a
 * non-Claude model through the OpenClaw gateway — is not started.
 */
export function claudeGatewayMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.CLAWO_CLAUDE_GATEWAY?.trim().toLowerCase();
  return v === '1' || v === 'true';
}

export function isClaudeModel(model: string): boolean {
  const l = model.toLowerCase();
  return (
    l.includes('claude') ||
    l.includes('opus') ||
    l.includes('sonnet') ||
    l.includes('haiku') ||
    l.includes('fable') ||
    l.includes('mythos')
  );
}

/** Rough token estimate: ~4 chars per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Resolve a model string to its full definition. Throws for unknown models. */
export function lookupModelStrict(idOrAlias: string): ModelDef {
  const m = lookupModel(idOrAlias);
  if (!m) throw new Error(`Unknown model: ${idOrAlias}`);
  return m;
}
