// ============================================================
// AI cost estimation (estimates only, not invoices).
//
// Pure helpers used by `logAiUsage` to persist an estimated USD/COP
// cost per chat call. Rates are configurable per deployment:
//  - `AI_PRICING_JSON`: JSON object overriding/adding entries to the
//    default map, keyed by exact model ID:
//      { "deepseek/deepseek-v4-flash": { "input": 0.07, "output": 0.14 } }
//    Values are USD per 1M tokens.
//  - `AI_USD_COP_RATE`: USD→COP conversion rate (default 3500).
//
// Defaults are conservative estimates verified from public provider
// pricing on 2026-12-15 (see docs/ai-providers.md and
// docs/ai-subprocessors.md). OpenRouter routes to endpoints whose
// price varies; treat the persisted number as an estimate. Models not
// in the map yield `null` cost rather than invented precision.
// ============================================================

import type { AiUsage } from './types'

export interface ModelPricing {
  /** USD per 1M input/prompt tokens. */
  input: number
  /** USD per 1M output/completion tokens. */
  output: number
}

export const DEFAULT_USD_COP_RATE = 3500

/**
 * USD per 1M tokens by model ID. Chat models plus the default embeddings
 * models (input-only, output 0) so future logging can reuse the map.
 */
export const DEFAULT_PRICING_USD_PER_MILLION: Readonly<
  Record<string, ModelPricing>
> = Object.freeze({
  // Primary (OpenRouter; cheap ZDR endpoint range $0.07–0.09 / $0.14–0.18).
  'deepseek/deepseek-v4-flash': { input: 0.07, output: 0.14 },
  // Fallback (Mistral Small 4).
  'mistral-small-latest': { input: 0.15, output: 0.6 },
  // Vision default (Gemini 3.8 Flash promo pricing; rises in 2027).
  'google/gemini-3.8-flash': { input: 0.75, output: 3.75 },
  // Cheaper vision alternative.
  'qwen/qwen3.8-flash': { input: 0.15, output: 0.47 },
  // Embeddings (OpenAI text-embedding-3-small, $0.02/M input).
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'openai/text-embedding-3-small': { input: 0.02, output: 0 },
})

/**
 * Optional STT estimates (USD per audio minute) for documentation /
 * future logging. STT usage is not logged to `ai_usage_log` today.
 * OpenRouter Whisper pricing is approximate (~$0.0015/min), Mistral
 * Voxtral is published at $0.0035/min.
 */
export const DEFAULT_STT_PRICING_USD_PER_MINUTE: Readonly<
  Record<string, number>
> = Object.freeze({
  'openai/whisper-large-v3': 0.0015,
  'voxtral-mini-transcribe-3': 0.0035,
})

export interface ChatCostEstimate {
  costUsd: number
  costCop: number
  usdCopRate: number
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parsePricingOverrides(): Record<string, ModelPricing> {
  const raw = process.env.AI_PRICING_JSON?.trim()
  if (!raw) return {}
  const out: Record<string, ModelPricing> = {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn('[ai pricing] AI_PRICING_JSON must be a JSON object — ignored.')
      return out
    }
    for (const [model, value] of Object.entries(parsed)) {
      if (!model.trim() || !value || typeof value !== 'object') continue
      const entry = value as { input?: unknown; output?: unknown }
      if (
        isNonNegativeFinite(entry.input) &&
        isNonNegativeFinite(entry.output)
      ) {
        out[model.trim()] = { input: entry.input, output: entry.output }
      }
    }
  } catch {
    console.warn('[ai pricing] invalid AI_PRICING_JSON — using defaults.')
  }
  return out
}

function resolveUsdCopRate(): number {
  const raw = process.env.AI_USD_COP_RATE?.trim()
  if (!raw) return DEFAULT_USD_COP_RATE
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    console.warn(
      '[ai pricing] invalid AI_USD_COP_RATE — using default rate.',
    )
    return DEFAULT_USD_COP_RATE
  }
  return value
}

export function getModelPricing(model: string): ModelPricing | null {
  const id = model.trim()
  if (!id) return null
  const overrides = parsePricingOverrides()
  return overrides[id] ?? DEFAULT_PRICING_USD_PER_MILLION[id] ?? null
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * Estimate chat cost for one call from token usage. Returns null when
 * usage is missing or the model has no configured price (never invents
 * a cost for unknown models). USD rounded to 8 decimals (DB numeric
 * scale), COP to 4 decimals.
 */
export function estimateChatCost(args: {
  model: string
  usage: AiUsage | null
}): ChatCostEstimate | null {
  const { model, usage } = args
  if (!usage) return null
  const pricing = getModelPricing(model)
  if (!pricing) return null

  const promptTokens = Math.max(0, Number(usage.promptTokens) || 0)
  const completionTokens = Math.max(0, Number(usage.completionTokens) || 0)
  const rawUsd =
    (promptTokens / 1_000_000) * pricing.input +
    (completionTokens / 1_000_000) * pricing.output
  const usdCopRate = resolveUsdCopRate()

  return {
    costUsd: round(rawUsd, 8),
    costCop: round(rawUsd * usdCopRate, 4),
    usdCopRate: round(usdCopRate, 4),
  }
}
