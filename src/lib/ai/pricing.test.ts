import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PRICING_USD_PER_MILLION,
  DEFAULT_USD_COP_RATE,
  estimateChatCost,
  getModelPricing,
} from './pricing'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('pricing defaults', () => {
  it('exposes the default commercial model rates as USD per 1M tokens', () => {
    expect(DEFAULT_PRICING_USD_PER_MILLION['deepseek/deepseek-v4-flash']).toEqual({
      input: 0.07,
      output: 0.14,
    })
    expect(DEFAULT_PRICING_USD_PER_MILLION['mistral-small-latest']).toEqual({
      input: 0.15,
      output: 0.6,
    })
    expect(DEFAULT_PRICING_USD_PER_MILLION['google/gemini-3.8-flash']).toEqual({
      input: 0.75,
      output: 3.75,
    })
    expect(DEFAULT_PRICING_USD_PER_MILLION['qwen/qwen3.8-flash']).toEqual({
      input: 0.15,
      output: 0.47,
    })
    expect(DEFAULT_PRICING_USD_PER_MILLION['text-embedding-3-small']).toEqual({
      input: 0.02,
      output: 0,
    })
  })
})

describe('estimateChatCost', () => {
  it('computes prompt/completion cost in USD and COP with the default rate', () => {
    const cost = estimateChatCost({
      model: 'deepseek/deepseek-v4-flash',
      usage: {
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        totalTokens: 2_000_000,
      },
    })
    expect(cost).toEqual({
      costUsd: 0.21,
      costCop: 735,
      usdCopRate: DEFAULT_USD_COP_RATE,
    })
  })

  it('rounds USD to 8 decimals and COP to 4 decimals', () => {
    const cost = estimateChatCost({
      model: 'deepseek/deepseek-v4-flash',
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    })
    expect(cost).toEqual({
      costUsd: 0.00000294,
      costCop: 0.0103,
      usdCopRate: 3500,
    })
  })

  it('returns null when usage is missing or the model has no price', () => {
    expect(
      estimateChatCost({
        model: 'deepseek/deepseek-v4-flash',
        usage: null,
      }),
    ).toBeNull()
    expect(
      estimateChatCost({
        model: 'unknown/model',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      }),
    ).toBeNull()
    expect(getModelPricing('unknown/model')).toBeNull()
  })

  it('applies AI_USD_COP_RATE override and falls back on invalid values', () => {
    vi.stubEnv('AI_USD_COP_RATE', '4000')
    expect(
      estimateChatCost({
        model: 'deepseek/deepseek-v4-flash',
        usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      }),
    ).toEqual({ costUsd: 0.07, costCop: 280, usdCopRate: 4000 })

    vi.stubEnv('AI_USD_COP_RATE', 'not-a-number')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      estimateChatCost({
        model: 'deepseek/deepseek-v4-flash',
        usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      })?.usdCopRate,
    ).toBe(DEFAULT_USD_COP_RATE)
    warn.mockRestore()
  })

  it('merges AI_PRICING_JSON overrides and ignores invalid JSON', () => {
    vi.stubEnv(
      'AI_PRICING_JSON',
      JSON.stringify({
        'my/model': { input: 1, output: 2 },
        'deepseek/deepseek-v4-flash': { input: 0.1, output: 0.2 },
        broken: { input: 'x', output: 1 },
      }),
    )
    expect(
      estimateChatCost({
        model: 'deepseek/deepseek-v4-flash',
        usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      })?.costUsd,
    ).toBe(0.1)
    expect(
      estimateChatCost({
        model: 'my/model',
        usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      })?.costUsd,
    ).toBe(1)
    expect(getModelPricing('broken')).toBeNull()

    vi.stubEnv('AI_PRICING_JSON', '{not-json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      estimateChatCost({
        model: 'deepseek/deepseek-v4-flash',
        usage: { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      })?.costUsd,
    ).toBe(0.07)
    warn.mockRestore()
  })
})
