import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetLegacyNanWarningForTests,
  isPlatformAiEnabled,
  loadPlatformAiConfig,
  loadPlatformAttribution,
  loadPlatformEmbeddingsConfig,
  loadPlatformFallbackConfig,
  platformConfigured,
  providerNameForHost,
} from './platform'

const ENV_KEYS = [
  'AI_PLATFORM_ENABLED',
  'AI_PLATFORM_PROVIDER',
  'AI_PLATFORM_BASE_URL',
  'AI_PLATFORM_MODEL',
  'NAN_API_KEY',
  'AI_PLATFORM_API_KEY',
  'OPENROUTER_API_KEY',
  'MISTRAL_API_KEY',
  'AI_PLATFORM_FALLBACK_PROVIDER',
  'AI_PLATFORM_FALLBACK_BASE_URL',
  'AI_PLATFORM_FALLBACK_MODEL',
  'AI_PLATFORM_FALLBACK_API_KEY',
  'AI_PLATFORM_ZDR',
  'AI_PLATFORM_PROVIDER_ONLY',
  'AI_PLATFORM_ATTRIBUTION_URL',
  'AI_PLATFORM_ATTRIBUTION_TITLE',
  'AI_EMBEDDINGS_API_KEY',
  'AI_EMBEDDINGS_BASE_URL',
  'AI_EMBEDDINGS_MODEL',
  'AI_EMBEDDINGS_DIMS',
  'AI_EMBEDDINGS_FALLBACK_API_KEY',
  'AI_EMBEDDINGS_FALLBACK_BASE_URL',
  'AI_EMBEDDINGS_FALLBACK_MODEL',
]

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  __resetLegacyNanWarningForTests()
})

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  vi.restoreAllMocks()
})

describe('platform AI feature flag', () => {
  it('is off when unset or false', () => {
    expect(isPlatformAiEnabled()).toBe(false)
    process.env.AI_PLATFORM_ENABLED = 'false'
    expect(isPlatformAiEnabled()).toBe(false)
    process.env.AI_PLATFORM_ENABLED = '0'
    expect(isPlatformAiEnabled()).toBe(false)
  })

  it('is on for true or 1 (case-insensitive)', () => {
    process.env.AI_PLATFORM_ENABLED = 'TRUE'
    expect(isPlatformAiEnabled()).toBe(true)
    process.env.AI_PLATFORM_ENABLED = '1'
    expect(isPlatformAiEnabled()).toBe(true)
  })
})

describe('providerNameForHost', () => {
  it('maps known hosts to real vendor names and keeps native providers', () => {
    expect(providerNameForHost('https://openrouter.ai/api/v1')).toBe('openrouter')
    expect(providerNameForHost('https://api.mistral.ai/v1')).toBe('mistral')
    expect(providerNameForHost('https://api.eu.mistral.ai/v1')).toBe('mistral')
    expect(providerNameForHost('https://api.nan.builders/v1')).toBe('nan')
    expect(providerNameForHost('https://api.openai.com/v1')).toBe('openai')
    expect(providerNameForHost('https://gateway.example/v1')).toBe(
      'openai_compatible',
    )
    expect(providerNameForHost(null, 'anthropic')).toBe('anthropic')
  })
})

describe('loadPlatformAiConfig', () => {
  it('returns null when the feature flag is off even with a key', () => {
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformAiConfig()).toBeNull()
    expect(platformConfigured()).toBe(false)
  })

  it('returns null when the flag is on but no platform key is set', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    expect(loadPlatformAiConfig()).toBeNull()
    expect(platformConfigured()).toBe(false)
  })

  it('AC-1.1: defaults to OpenRouter + deepseek/deepseek-v4-flash with ZDR routing', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    const config = loadPlatformAiConfig()
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')
    expect(config!.apiKey).toBe('or-key')
    expect(config!.providerName).toBe('openrouter')
    expect(config!.providerRouting).toEqual({
      zdr: true,
      data_collection: 'deny',
    })
    expect(config!.autoReplyEnabled).toBe(false)
    expect(platformConfigured()).toBe(true)
  })

  it('uses host-scoped OPENROUTER_API_KEY for the default OpenRouter host', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.OPENROUTER_API_KEY = 'or-alias'
    const config = loadPlatformAiConfig()
    expect(config!.apiKey).toBe('or-alias')
    expect(config!.providerName).toBe('openrouter')
  })

  it('AC-1.3: zero-downtime legacy NAN compat when only NAN_API_KEY exists, warning once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = loadPlatformAiConfig()
    expect(config).not.toBeNull()
    expect(config!.baseUrl).toBe('https://api.nan.builders/v1')
    expect(config!.model).toBe('deepseek-v4-flash')
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.providerName).toBe('nan')
    expect(config!.providerRouting).toBeUndefined()
    expect(config!.embeddings).toEqual({
      baseUrl: 'https://api.nan.builders/v1',
      apiKey: 'nan-key',
      model: 'qwen3-embedding',
      dimensions: 4096,
    })
    // Second load does not repeat the legacy warning.
    loadPlatformAiConfig()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('legacy NAN_API_KEY in use')
  })

  it('never prefers NAN_API_KEY once a commercial platform key exists', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_PLATFORM_API_KEY = 'alt-key'
    const config = loadPlatformAiConfig()
    expect(config!.apiKey).toBe('alt-key')
    expect(config!.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')
    expect(config!.providerName).toBe('openrouter')
  })

  it('AC-1.2: fails closed when OpenRouter base is set and only NAN_API_KEY exists', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-secret-canary'
    process.env.AI_PLATFORM_BASE_URL = 'https://openrouter.ai/api/v1'
    expect(loadPlatformAiConfig()).toBeNull()
    expect(platformConfigured()).toBe(false)
    expect(error).toHaveBeenCalled()
    expect(String(error.mock.calls[0][0])).not.toContain('nan-secret-canary')
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
  })

  it('resolves MISTRAL_API_KEY only for Mistral hosts and never sends NAN key there', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_BASE_URL = 'https://api.mistral.ai/v1'
    process.env.MISTRAL_API_KEY = 'mistral-key'
    const config = loadPlatformAiConfig()
    expect(config!.apiKey).toBe('mistral-key')
    expect(config!.providerName).toBe('mistral')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')

    delete process.env.MISTRAL_API_KEY
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformAiConfig()).toBeNull()
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('allows NAN_API_KEY on an explicit *.nan.builders base URL', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_BASE_URL = 'https://api.nan.builders/v1'
    process.env.NAN_API_KEY = 'nan-key'
    const config = loadPlatformAiConfig()
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.providerName).toBe('nan')
  })

  it('normalizes an OpenRouter base URL override and provider-only env', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_PLATFORM_BASE_URL = 'https://openrouter.ai/api/v1/'
    process.env.AI_PLATFORM_MODEL = 'deepseek/deepseek-v4-flash'
    process.env.AI_PLATFORM_PROVIDER_ONLY = 'cohere, deepinfra ,'
    const config = loadPlatformAiConfig()
    expect(config!.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')
    expect(config!.providerRouting).toEqual({
      zdr: true,
      data_collection: 'deny',
      only: ['cohere', 'deepinfra'],
    })
  })

  it('AI_PLATFORM_ZDR=false disables provider routing', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_PLATFORM_ZDR = 'false'
    expect(loadPlatformAiConfig()!.providerRouting).toBeUndefined()
  })

  it('supports native providers with AI_PLATFORM_API_KEY and clears baseUrl', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'sk-key'
    process.env.AI_PLATFORM_PROVIDER = 'openai'
    const config = loadPlatformAiConfig()
    expect(config!.provider).toBe('openai')
    expect(config!.providerName).toBe('openai')
    expect(config!.baseUrl).toBeNull()
    expect(config!.model).toBe('gpt-5.4-mini')
  })

  it('native providers ignore NAN_API_KEY and require AI_PLATFORM_API_KEY', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_PROVIDER = 'openai'
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformAiConfig()).toBeNull()
  })

  it('returns null for an invalid base URL', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_PLATFORM_BASE_URL = 'not-a-url'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadPlatformAiConfig()).toBeNull()
  })
})

describe('loadPlatformAttribution', () => {
  it('returns Chatteo defaults and honors env overrides', () => {
    expect(loadPlatformAttribution()).toEqual({
      referer: 'https://chatteo.co',
      title: 'Chatteo',
    })
    process.env.AI_PLATFORM_ATTRIBUTION_URL = 'https://app.example'
    process.env.AI_PLATFORM_ATTRIBUTION_TITLE = 'My App'
    expect(loadPlatformAttribution()).toEqual({
      referer: 'https://app.example',
      title: 'My App',
    })
  })
})

describe('loadPlatformFallbackConfig', () => {
  it('returns null unless a usable fallback key is set', () => {
    expect(loadPlatformFallbackConfig()).toBeNull()
  })

  it('AC-1.4: defaults to Mistral with explicit fallback key', () => {
    process.env.AI_PLATFORM_FALLBACK_API_KEY = 'mistral-fb-key'
    const config = loadPlatformFallbackConfig()
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.baseUrl).toBe('https://api.mistral.ai/v1')
    expect(config!.model).toBe('mistral-small-latest')
    expect(config!.apiKey).toBe('mistral-fb-key')
    expect(config!.providerName).toBe('mistral')
    expect(config!.source).toBe('platform')
    expect(config!.providerRouting).toBeUndefined()
  })

  it('accepts MISTRAL_API_KEY for the default Mistral host, never NAN_API_KEY', () => {
    process.env.MISTRAL_API_KEY = 'mistral-env-key'
    expect(loadPlatformFallbackConfig()!.apiKey).toBe('mistral-env-key')
    delete process.env.MISTRAL_API_KEY
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformFallbackConfig()).toBeNull()
  })

  it('can be overridden entirely via env (custom non-Mistral needs explicit key)', () => {
    process.env.AI_PLATFORM_FALLBACK_PROVIDER = 'openai_compatible'
    process.env.AI_PLATFORM_FALLBACK_BASE_URL = 'https://8.8.8.8/v1'
    process.env.AI_PLATFORM_FALLBACK_MODEL = 'fb-model'
    process.env.OPENROUTER_API_KEY = 'or-key'
    expect(loadPlatformFallbackConfig()).toBeNull()
    process.env.AI_PLATFORM_FALLBACK_API_KEY = 'fb-key'
    const config = loadPlatformFallbackConfig()
    expect(config!.baseUrl).toBe('https://8.8.8.8/v1')
    expect(config!.model).toBe('fb-model')
    expect(config!.apiKey).toBe('fb-key')
    expect(config!.providerName).toBe('openai_compatible')
  })

  it('allows NAN_API_KEY only when the fallback base URL is a NaN host', () => {
    process.env.AI_PLATFORM_FALLBACK_BASE_URL = 'https://api.nan.builders/v1'
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformFallbackConfig()!.apiKey).toBe('nan-key')
  })
})

describe('loadPlatformEmbeddingsConfig', () => {
  it('returns null when the feature flag is off even with a key', () => {
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
  })

  it('keeps legacy NAN embeddings (qwen3-embedding / 4096) for legacy compat', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()).toEqual({
      baseUrl: 'https://api.nan.builders/v1',
      apiKey: 'nan-key',
      model: 'qwen3-embedding',
      dimensions: 4096,
    })
  })

  it('AC-1.5: commercial default is OpenAI text-embedding-3-small / 1536 with dedicated key', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_EMBEDDINGS_API_KEY = 'openai-key'
    expect(loadPlatformEmbeddingsConfig()).toEqual({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'openai-key',
      model: 'text-embedding-3-small',
      dimensions: 1536,
    })
  })

  it('never sends platform/OpenRouter/NAN keys to api.openai.com', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.OPENROUTER_API_KEY = 'or-alias'
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
  })

  it('reuses the platform/OpenRouter key only when the embeddings base URL is OpenRouter', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_EMBEDDINGS_BASE_URL = 'https://openrouter.ai/api/v1'
    const config = loadPlatformEmbeddingsConfig()
    expect(config).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'or-key',
      model: 'text-embedding-3-small',
      dimensions: 1536,
    })

    delete process.env.AI_PLATFORM_API_KEY
    process.env.OPENROUTER_API_KEY = 'or-alias'
    expect(loadPlatformEmbeddingsConfig()!.apiKey).toBe('or-alias')
  })

  it('uses AI_EMBEDDINGS_API_KEY even when legacy NAN chat compat would apply', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_EMBEDDINGS_API_KEY = 'embedded-key'
    process.env.AI_EMBEDDINGS_BASE_URL = 'https://emb.example/v1/'
    process.env.AI_EMBEDDINGS_MODEL = 'custom-embed'
    process.env.AI_EMBEDDINGS_DIMS = '1024'
    expect(loadPlatformEmbeddingsConfig()).toEqual({
      baseUrl: 'https://emb.example/v1',
      apiKey: 'embedded-key',
      model: 'custom-embed',
      dimensions: 1024,
    })
  })

  it('ignores invalid dims/base URL', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_EMBEDDINGS_API_KEY = 'emb-key'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.AI_EMBEDDINGS_DIMS = 'abc'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
    process.env.AI_EMBEDDINGS_DIMS = '1024'
    process.env.AI_EMBEDDINGS_BASE_URL = 'not-a-url'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
    spy.mockRestore()
  })

  it('builds an optional fallback when model/dims are compatible', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_EMBEDDINGS_API_KEY = 'openai-key'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_EMBEDDINGS_FALLBACK_BASE_URL = 'https://openrouter.ai/api/v1'
    process.env.AI_EMBEDDINGS_FALLBACK_MODEL = 'openai/text-embedding-3-small'
    const config = loadPlatformEmbeddingsConfig()
    expect(config).toEqual({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'openai-key',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      fallback: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'or-key',
        model: 'openai/text-embedding-3-small',
        dimensions: 1536,
      },
    })
  })

  it('ignores a fallback with a mismatched model and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_EMBEDDINGS_API_KEY = 'openai-key'
    process.env.AI_EMBEDDINGS_FALLBACK_BASE_URL = 'https://openrouter.ai/api/v1'
    process.env.AI_EMBEDDINGS_FALLBACK_MODEL = 'qwen3-embedding'
    process.env.AI_EMBEDDINGS_FALLBACK_API_KEY = 'or-fb'
    const config = loadPlatformEmbeddingsConfig()
    expect(config!.fallback).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('AI_EMBEDDINGS_FALLBACK_MODEL'),
    )
  })
})
