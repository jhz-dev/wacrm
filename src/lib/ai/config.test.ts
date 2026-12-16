import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ allowByok: true }))

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}))

vi.mock('@/lib/billing/subscription', () => ({
  allowsByok: async () => h.allowByok,
}))

import { loadAiConfig, resolveEmbeddingsConfig } from './config'

function dbReturning(row: Record<string, unknown> | null): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  }
  return chain as unknown as SupabaseClient
}

const ROW = {
  ai_mode: null,
  provider: 'openai',
  model: 'gpt-x',
  base_url: null,
  api_key: 'enc-key',
  system_prompt: null,
  is_active: false,
  auto_reply_enabled: false,
  auto_reply_max_per_conversation: 3,
  embeddings_api_key: null,
}

const PLATFORM_ENV_KEYS = [
  'AI_PLATFORM_ENABLED',
  'AI_PLATFORM_PROVIDER',
  'AI_PLATFORM_BASE_URL',
  'AI_PLATFORM_MODEL',
  'NAN_API_KEY',
  'AI_PLATFORM_API_KEY',
  'OPENROUTER_API_KEY',
  'MISTRAL_API_KEY',
  'AI_PLATFORM_ZDR',
  'AI_PLATFORM_PROVIDER_ONLY',
  'AI_PLATFORM_FALLBACK_PROVIDER',
  'AI_PLATFORM_FALLBACK_BASE_URL',
  'AI_PLATFORM_FALLBACK_MODEL',
  'AI_PLATFORM_FALLBACK_API_KEY',
  'AI_EMBEDDINGS_API_KEY',
  'AI_EMBEDDINGS_BASE_URL',
  'AI_EMBEDDINGS_MODEL',
  'AI_EMBEDDINGS_DIMS',
  'AI_EMBEDDINGS_FALLBACK_API_KEY',
  'AI_EMBEDDINGS_FALLBACK_BASE_URL',
  'AI_EMBEDDINGS_FALLBACK_MODEL',
]

beforeEach(() => {
  h.allowByok = true
  for (const key of PLATFORM_ENV_KEYS) delete process.env[key]
})

afterEach(() => {
  for (const key of PLATFORM_ENV_KEYS) delete process.env[key]
})

describe('loadAiConfig requireActive', () => {
  it('returns null for an inactive config by default', async () => {
    expect(await loadAiConfig(dbReturning(ROW), 'acct')).toBeNull()
  })

  it('returns the config when requireActive is false (Playground path)', async () => {
    const config = await loadAiConfig(dbReturning(ROW), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai')
    expect(config!.baseUrl).toBeNull()
    expect(config!.apiKey).toBe('plain:enc-key')
    expect(config!.source).toBe('byok')
    expect(config!.embeddings).toBeNull()
  })

  it('returns null when there is no row', async () => {
    expect(
      await loadAiConfig(dbReturning(null), 'acct', { requireActive: false }),
    ).toBeNull()
  })
})

describe('loadAiConfig platform routing (AI_PLATFORM_ENABLED)', () => {
  it('flag off keeps the exact legacy BYOK path even if ai_mode=platform', async () => {
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'platform',
        api_key: 'enc-key',
        is_active: true,
      }),
      'acct',
    )
    expect(config).not.toBeNull()
    expect(config!.source).toBe('byok')
    expect(config!.apiKey).toBe('plain:enc-key')
    expect(config!.provider).toBe('openai')
  })

  it('flag off + no key still returns null (legacy)', async () => {
    expect(
      await loadAiConfig(
        dbReturning({ ...ROW, ai_mode: 'platform', api_key: null, is_active: true }),
        'acct',
      ),
    ).toBeNull()
  })

  it('platform enabled + no row: requireActive true returns null (auto-reply stays off)', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    expect(await loadAiConfig(dbReturning(null), 'acct')).toBeNull()
  })

  it('platform enabled + no row + requireActive false returns platform config with auto-reply off', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(dbReturning(null), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.model).toBe('deepseek-v4-flash')
    expect(config!.baseUrl).toBe('https://api.nan.builders/v1')
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.isActive).toBe(false)
    expect(config!.autoReplyEnabled).toBe(false)
  })

  it('platform enabled + active platform row overlays per-account settings', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'platform',
        provider: 'openai',
        model: 'stale-model',
        base_url: null,
        api_key: null,
        system_prompt: 'Sé amable',
        is_active: true,
        auto_reply_enabled: true,
        auto_reply_max_per_conversation: 5,
        handoff_agent_id: 'agent-1',
        embeddings_api_key: 'enc-emb',
      }),
      'acct',
    )
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.provider).toBe('openai_compatible')
    expect(config!.model).toBe('deepseek-v4-flash')
    expect(config!.baseUrl).toBe('https://api.nan.builders/v1')
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.systemPrompt).toBe('Sé amable')
    expect(config!.isActive).toBe(true)
    expect(config!.autoReplyEnabled).toBe(true)
    expect(config!.autoReplyMaxPerConversation).toBe(5)
    expect(config!.handoffAgentId).toBe('agent-1')
    expect(config!.embeddingsApiKey).toBe('plain:enc-emb')
  })

  it('platform enabled + inactive platform row respects requireActive', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const row = {
      ...ROW,
      ai_mode: 'platform',
      api_key: null,
      is_active: false,
    }
    expect(await loadAiConfig(dbReturning(row), 'acct')).toBeNull()
    const config = await loadAiConfig(dbReturning(row), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.isActive).toBe(false)
    expect(config!.autoReplyEnabled).toBe(false)
  })

  it('BYOK row with ai_mode=byok and key uses the account key even with platform enabled', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        provider: 'openai',
        model: 'gpt-x',
        api_key: 'enc-key',
        is_active: true,
      }),
      'acct',
    )
    expect(config).not.toBeNull()
    expect(config!.source).toBe('byok')
    expect(config!.apiKey).toBe('plain:enc-key')
    expect(config!.model).toBe('gpt-x')
  })

  it('ai_mode=byok without a key falls back to platform when available', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        api_key: null,
        is_active: true,
        system_prompt: 'ctx',
      }),
      'acct',
    )
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.systemPrompt).toBe('ctx')
  })

  it('platform enabled but platform key missing: byok row still works, platform row returns null', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    const byok = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        api_key: 'enc-key',
        is_active: true,
      }),
      'acct',
    )
    expect(byok?.source).toBe('byok')
    const platform = await loadAiConfig(
      dbReturning({ ...ROW, ai_mode: 'platform', api_key: null, is_active: true }),
      'acct',
    )
    expect(platform).toBeNull()
  })

  it('AI_PLATFORM_API_KEY is used when NAN_API_KEY is absent', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_PLATFORM_API_KEY = 'alt-key'
    const config = await loadAiConfig(dbReturning(null), 'acct', {
      requireActive: false,
    })
    expect(config?.apiKey).toBe('alt-key')
    expect(config?.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config?.model).toBe('deepseek/deepseek-v4-flash')
    expect(config?.providerName).toBe('openrouter')
  })

  it('prefers the commercial platform config once AI_PLATFORM_API_KEY exists', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_PLATFORM_API_KEY = 'or-key'
    process.env.AI_EMBEDDINGS_API_KEY = 'openai-key'
    const config = await loadAiConfig(dbReturning(null), 'acct', {
      requireActive: false,
    })
    expect(config?.apiKey).toBe('or-key')
    expect(config?.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(config?.providerName).toBe('openrouter')
    expect(config?.providerRouting).toEqual({
      zdr: true,
      data_collection: 'deny',
    })
    expect(config?.embeddings).toEqual({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'openai-key',
      model: 'text-embedding-3-small',
      dimensions: 1536,
    })
  })

  it('BYOK openrouter config gets a real providerName', async () => {
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        base_url: 'https://openrouter.ai/api/v1',
        api_key: 'enc-key',
        is_active: true,
      }),
      'acct',
    )
    expect(config?.providerName).toBe('openrouter')
  })

  it('resolves platform embeddings when enabled and exposes them on AiConfig', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(dbReturning(null), 'acct', {
      requireActive: false,
    })
    expect(config!.embeddings).toEqual({
      baseUrl: 'https://api.nan.builders/v1',
      apiKey: 'nan-key',
      model: 'qwen3-embedding',
      dimensions: 4096,
    })
    expect(config!.embeddingsApiKey).toBe('nan-key')
  })

  it('keeps platform embeddings off when AI_PLATFORM_ENABLED is off', async () => {
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        api_key: null,
        is_active: true,
      }),
      'acct',
    )
    // Legacy path requires a BYOK chat key, so no config at all here.
    expect(config).toBeNull()
  })
})

describe('resolveEmbeddingsConfig', () => {
  it('uses stored BYOK embeddings key with OpenAI defaults 1536', async () => {
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'enc-emb',
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res).toEqual({
      corrupt: false,
      config: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'plain:enc-emb',
        model: 'text-embedding-3-small',
        dimensions: 1536,
      },
    })
  })

  it('honors per-account embedding_model/embedding_dims overrides', async () => {
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'enc-emb',
        embedding_model: 'custom-embed',
        embedding_dims: 768,
      }),
      'acct',
    )
    expect(res.config).toMatchObject({
      model: 'custom-embed',
      dimensions: 768,
      apiKey: 'plain:enc-emb',
    })
  })

  it('BYOK test key wins over platform embeddings env', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'enc-emb',
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res.config!.apiKey).toBe('plain:enc-emb')
    expect(res.config!.model).toBe('text-embedding-3-small')
  })

  it('falls back to platform embeddings env when no BYOK key exists', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: null,
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res).toEqual({
      corrupt: false,
      config: {
        baseUrl: 'https://api.nan.builders/v1',
        apiKey: 'nan-key',
        model: 'qwen3-embedding',
        dimensions: 4096,
      },
    })
  })

  it('returns null config when platform flag is off and there is no BYOK key', async () => {
    process.env.NAN_API_KEY = 'nan-key'
    const res = await resolveEmbeddingsConfig(
      dbReturning({ embeddings_api_key: null, embedding_model: null, embedding_dims: null }),
      'acct',
    )
    expect(res).toEqual({ corrupt: false, config: null })
  })

  it('honors AI_EMBEDDINGS_* env overrides and key priority', async () => {
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.AI_EMBEDDINGS_API_KEY = 'dedicated-key'
    process.env.NAN_API_KEY = 'nan-key'
    process.env.AI_EMBEDDINGS_BASE_URL = 'https://emb.example/v1/'
    process.env.AI_EMBEDDINGS_MODEL = 'custom-model'
    process.env.AI_EMBEDDINGS_DIMS = '1024'
    const res = await resolveEmbeddingsConfig(
      dbReturning({ embeddings_api_key: null, embedding_model: null, embedding_dims: null }),
      'acct',
    )
    expect(res.config).toEqual({
      baseUrl: 'https://emb.example/v1',
      apiKey: 'dedicated-key',
      model: 'custom-model',
      dimensions: 1024,
    })
  })

  it('marks a corrupt BYOK embeddings key as corrupt and returns no config', async () => {
    vi.resetModules()
    vi.doMock('@/lib/whatsapp/encryption', () => ({
      decrypt: () => {
        throw new Error('bad ciphertext')
      },
    }))
    const fresh = await import('./config')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await fresh.resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'broken',
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res).toEqual({ corrupt: true, config: null })
    spy.mockRestore()
    vi.doUnmock('@/lib/whatsapp/encryption')
    vi.resetModules()
  })
})


describe('loadAiConfig BYOK gating (plan without BYOK)', () => {
  it('ignores a stored BYOK row and uses platform when allow_byok is false', async () => {
    h.allowByok = false
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const config = await loadAiConfig(
      dbReturning({
        ...ROW,
        ai_mode: 'byok',
        provider: 'openai',
        model: 'gpt-x',
        api_key: 'enc-key',
        embeddings_api_key: 'enc-emb',
        is_active: true,
        system_prompt: 'ctx',
      }),
      'acct',
    )
    expect(config).not.toBeNull()
    expect(config!.source).toBe('platform')
    expect(config!.apiKey).toBe('nan-key')
    expect(config!.model).toBe('deepseek-v4-flash')
    expect(config!.embeddingsApiKey).toBe('nan-key')
    expect(config!.systemPrompt).toBe('ctx')
  })

  it('returns null when BYOK is disallowed and platform AI is off (ignores stored key)', async () => {
    h.allowByok = false
    const config = await loadAiConfig(
      dbReturning({ ...ROW, ai_mode: 'byok', api_key: 'enc-key', is_active: true }),
      'acct',
    )
    expect(config).toBeNull()
  })

  it('ignores stored BYOK embeddings and falls back to platform embeddings', async () => {
    h.allowByok = false
    process.env.AI_PLATFORM_ENABLED = 'true'
    process.env.NAN_API_KEY = 'nan-key'
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'enc-emb',
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res).toEqual({
      corrupt: false,
      config: {
        baseUrl: 'https://api.nan.builders/v1',
        apiKey: 'nan-key',
        model: 'qwen3-embedding',
        dimensions: 4096,
      },
    })
  })

  it('does not decrypt or use stored embeddings when BYOK disallowed and platform off', async () => {
    h.allowByok = false
    const res = await resolveEmbeddingsConfig(
      dbReturning({
        embeddings_api_key: 'enc-emb',
        embedding_model: null,
        embedding_dims: null,
      }),
      'acct',
    )
    expect(res).toEqual({ corrupt: false, config: null })
  })
})
