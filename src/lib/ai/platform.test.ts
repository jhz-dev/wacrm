import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isPlatformAiEnabled,
  loadPlatformAiConfig,
  loadPlatformEmbeddingsConfig,
  loadPlatformFallbackConfig,
  platformConfigured,
} from './platform'

const ENV_KEYS = [
  'AI_PLATFORM_ENABLED',
  'AI_PLATFORM_PROVIDER',
  'AI_PLATFORM_BASE_URL',
  'AI_PLATFORM_MODEL',
  'NAN_API_KEY',
  'AI_PLATFORM_API_KEY',
  'AI_PLATFORM_FALLBACK_PROVIDER',
  'AI_PLATFORM_FALLBACK_BASE_URL',
  'AI_PLATFORM_FALLBACK_MODEL',
  'AI_PLATFORM_FALLBACK_API_KEY',
  'AI_EMBEDDINGS_API_KEY',
  'AI_EMBEDDINGS_BASE_URL',
  'AI_EMBEDDINGS_MODEL',
  'AI_EMBEDDINGS_DIMS',
]

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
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

  it('returns the env-driven defaults (NaN / deepseek-v4-flash)', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = loadPlatformAiConfig()
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.baseUrl).toBe('https://api.nan.builders/v1')
    expect(config!.model).toBe('deepseek-v4-flash')
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.autoReplyEnabled).toBe(false)
    expect(platformConfigured()).toBe(true)
  })

  it('prefers NAN_API_KEY over AI_PLATFORM_API_KEY', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_PLATFORM_API_KEY = 'alt-key'
    expect(loadPlatformAiConfig()!.apiKey).toBe('nan-key')
  })

  it('falls back to AI_PLATFORM_API_KEY', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'alt-key'
    expect(loadPlatformAiConfig()!.apiKey).toBe('alt-key')
  })

  it('is swappable via env without code changes (OpenRouter)', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'or-key'
    process.env.AI_PLATFORM_BASE_URL = 'https://openrouter.ai/api/v1/'
    process.env.AI_PLATFORM_MODEL = 'deepseek/deepseek-v4-flash'
    const config = loadPlatformAiConfig()
    expect(config!.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')
  })

  it('supports native providers and clears baseUrl', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'sk-key'
    process.env.AI_PLATFORM_PROVIDER = 'openai'
    const config = loadPlatformAiConfig()
    expect(config!.provider).toBe('openai')
    expect(config!.baseUrl).toBeNull()
    expect(config!.model).toBe('gpt-5.4-mini')
  })

  it('returns null for an invalid base URL', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_PLATFORM_BASE_URL = 'not-a-url'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadPlatformAiConfig()).toBeNull()
  })
})

describe('loadPlatformFallbackConfig', () => {
  it('returns null unless a fallback key is set', () => {
    expect(loadPlatformFallbackConfig()).toBeNull()
  })

  it('defaults to the OpenRouter Chatteo preset', () => {
    process.env.AI_PLATFORM_FALLBACK_API_KEY = 'or-key'
    const config = loadPlatformFallbackConfig()
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config!.model).toBe('deepseek/deepseek-v4-flash')
    expect(config!.apiKey).toBe('or-key')
    expect(config!.source).toBe('platform')
  })

  it('can be overridden entirely via env', () => {
    process.env.AI_PLATFORM_FALLBACK_API_KEY = 'fb-key'
    process.env.AI_PLATFORM_FALLBACK_PROVIDER = 'openai_compatible'
    process.env.AI_PLATFORM_FALLBACK_BASE_URL = 'https://8.8.8.8/v1'
    process.env.AI_PLATFORM_FALLBACK_MODEL = 'fb-model'
    const config = loadPlatformFallbackConfig()
    expect(config!.baseUrl).toBe('https://8.8.8.8/v1')
    expect(config!.model).toBe('fb-model')
  })
})

describe('loadPlatformEmbeddingsConfig', () => {
  it('returns null when the feature flag is off even with a key', () => {
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
  })

  it('returns defaults (NaN / qwen3-embedding / 4096) when enabled with a key', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()).toEqual({
      baseUrl: 'https://api.nan.builders/v1',
      apiKey: 'nan-key',
      model: 'qwen3-embedding',
      dimensions: 4096,
    })
  })

  it('resolves key priority AI_EMBEDDINGS_API_KEY → NAN_API_KEY → AI_PLATFORM_API_KEY', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'platform-key'
    expect(loadPlatformEmbeddingsConfig()!.apiKey).toBe('platform-key')
    process.env.NAN_API_KEY = 'nan-key'
    expect(loadPlatformEmbeddingsConfig()!.apiKey).toBe('nan-key')
    process.env.AI_EMBEDDINGS_API_KEY = 'emb-key'
    expect(loadPlatformEmbeddingsConfig()!.apiKey).toBe('emb-key')
  })

  it('honors AI_EMBEDDINGS_BASE_URL/MODEL/DIMS and base URL fallback', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_PLATFORM_BASE_URL = 'https://gateway.example/v1/'
    expect(loadPlatformEmbeddingsConfig()!.baseUrl).toBe('https://gateway.example/v1')
    process.env.AI_EMBEDDINGS_BASE_URL = 'https://emb.example/v1'
    process.env.AI_EMBEDDINGS_MODEL = 'custom-embed'
    process.env.AI_EMBEDDINGS_DIMS = '1024'
    expect(loadPlatformEmbeddingsConfig()).toEqual({
      baseUrl: 'https://emb.example/v1',
      apiKey: 'nan-key',
      model: 'custom-embed',
      dimensions: 1024,
    })
  })

  it('ignores invalid dims/base URL', () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.AI_EMBEDDINGS_DIMS = 'abc'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
    process.env.AI_EMBEDDINGS_DIMS = '1024'
    process.env.AI_EMBEDDINGS_BASE_URL = 'not-a-url'
    expect(loadPlatformEmbeddingsConfig()).toBeNull()
    spy.mockRestore()
  })
})
