import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}))

import { loadAiConfig } from './config'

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
]

beforeEach(() => {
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
  })
})
