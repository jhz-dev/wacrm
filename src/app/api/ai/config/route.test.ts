import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  validateCalls: [] as { provider: string; apiKey: string; baseUrl: string | null }[],
  embedCalls: [] as {
    baseUrl: string
    apiKey: string
    model: string
    dimensions: number
  }[],
  updates: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

function fakeSupabase() {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: h.stored, error: null }),
    update: (patch: Record<string, unknown>) => ({
      eq: async () => {
        h.updates.push(patch)
        return { error: null }
      },
    }),
    insert: async (row: Record<string, unknown>) => {
      h.inserts.push(row)
      return { error: null }
    },
  }
  return { from: () => chain }
}

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: fakeSupabase(),
  }),
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: fakeSupabase(),
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => `plain:${value}`,
  encrypt: (value: string) => `enc:${value}`,
}))

vi.mock('@/lib/ai/validate', () => ({
  validateAiCredentials: async (cfg: { provider: string; apiKey: string; baseUrl: string | null }) => {
    h.validateCalls.push({ provider: cfg.provider, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl })
  },
}))

vi.mock('@/lib/ai/embeddings', () => ({
  embedTexts: async (cfg: {
    baseUrl: string
    apiKey: string
    model: string
    dimensions: number
  }) => {
    h.embedCalls.push(cfg)
    return []
  },
}))

import { GET, POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/config', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

function get() {
  return GET() as unknown as Promise<{
    status: number
    body: Record<string, unknown>
  }>
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.validateCalls = []
  h.embedCalls = []
  h.updates = []
  h.inserts = []
  h.stored = {
    id: 'cfg-1',
    provider: 'openai_compatible',
    model: 'm',
    base_url: 'https://8.8.8.8/v1',
    api_key: 'enc-key',
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/ai/config stored key reuse', () => {
  it('keeps the stored key when only non-credential fields change', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://8.8.8.8/v1',
      system_prompt: 'Be brief',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]).not.toHaveProperty('api_key')
    expect(h.updates[0].ai_mode).toBe('byok')
  })

  it('reuses the stored key when the model changes on the same endpoint', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm2', base_url: 'https://8.8.8.8/v1/' })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'plain:enc-key', baseUrl: 'https://8.8.8.8/v1/' },
    ])
  })

  it('refuses to move the stored key to a new base URL', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm', base_url: 'https://1.1.1.1/v1' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('refuses to move the stored key to a new provider', async () => {
    const res = await post({ provider: 'anthropic', model: 'claude' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('saves a new base URL together with a freshly entered key', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://1.1.1.1/v1',
      api_key: 'new-key',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'new-key', baseUrl: 'https://1.1.1.1/v1' },
    ])
    expect(h.updates[0]).toMatchObject({ base_url: 'https://1.1.1.1/v1', api_key: 'enc:new-key' })
  })

  it('rejects an invalid ai_mode', async () => {
    const res = await post({ ai_mode: 'magic', provider: 'openai', model: 'gpt' })
    expect(res.status).toBe(400)
    expect(h.updates).toHaveLength(0)
  })

  it('validates a new embeddings key with the BYOK config and stores model/dims', async () => {
    const res = await post({
      provider: 'openai',
      model: 'gpt',
      api_key: 'new-key',
      embeddings_api_key: 'sk-emb',
      embedding_model: 'custom-embed',
      embedding_dims: 768,
    })
    expect(res.status).toBe(200)
    expect(h.embedCalls).toEqual([
      {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-emb',
        model: 'custom-embed',
        dimensions: 768,
      },
    ])
    expect(h.updates[0]).toMatchObject({
      embeddings_api_key: 'enc:sk-emb',
      embedding_model: 'custom-embed',
      embedding_dims: 768,
    })
  })

  it('rejects invalid embedding_dims before saving', async () => {
    const res = await post({
      provider: 'openai',
      model: 'gpt',
      api_key: 'new-key',
      embedding_dims: 0,
    })
    expect(res.status).toBe(400)
    expect(h.embedCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })
})

describe('POST /api/ai/config platform mode', () => {
  const platformEnv = () => {
    vi.stubEnv('AI_PLATFORM_ENABLED', 'true')
    vi.stubEnv('NAN_API_KEY', 'nan-canary-key')
  }

  it('saves without an api_key, skips provider validation and clears stored BYOK key', async () => {
    platformEnv()
    const res = await post({
      ai_mode: 'platform',
      system_prompt: 'Sé amable',
      is_active: true,
      auto_reply_enabled: true,
      auto_reply_max_per_conversation: 3,
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]).toMatchObject({
      ai_mode: 'platform',
      provider: 'openai_compatible',
      model: 'deepseek-v4-flash',
      base_url: 'https://api.nan.builders/v1',
      api_key: null,
      system_prompt: 'Sé amable',
      is_active: true,
      auto_reply_enabled: true,
    })
    expect(JSON.stringify(res.body)).not.toContain('nan-canary-key')
  })

  it('inserts a platform row with api_key NULL when none exists yet', async () => {
    platformEnv()
    h.stored = null
    const res = await post({ ai_mode: 'platform', is_active: true })
    expect(res.status).toBe(200)
    expect(h.inserts).toHaveLength(1)
    expect(h.inserts[0]).toMatchObject({
      ai_mode: 'platform',
      api_key: null,
      provider: 'openai_compatible',
      model: 'deepseek-v4-flash',
    })
    expect(JSON.stringify(res.body)).not.toContain('nan-canary-key')
  })

  it('rejects platform mode when platform AI is not configured', async () => {
    vi.stubEnv('AI_PLATFORM_ENABLED', 'false')
    const res = await post({ ai_mode: 'platform' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
    expect(h.inserts).toHaveLength(0)
  })
})

describe('GET /api/ai/config', () => {
  it('returns safe defaults when unconfigured and reports platform availability', async () => {
    vi.stubEnv('AI_PLATFORM_ENABLED', 'true')
    vi.stubEnv('NAN_API_KEY', 'nan-canary-key')
    h.stored = null
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      configured: false,
      ai_mode: 'platform',
      platform_available: true,
      has_key: false,
      has_embeddings_key: false,
    })
    expect(JSON.stringify(res.body)).not.toContain('nan-canary-key')
  })

  it('platform row never leaks env values or key material', async () => {
    vi.stubEnv('AI_PLATFORM_ENABLED', 'true')
    vi.stubEnv('NAN_API_KEY', 'nan-canary-key')
    vi.stubEnv('AI_PLATFORM_BASE_URL', 'https://secret-platform.example/v1')
    h.stored = {
      ai_mode: 'platform',
      provider: 'openai_compatible',
      model: 'deepseek-v4-flash',
      base_url: 'https://secret-platform.example/v1',
      api_key: null,
      embeddings_api_key: 'enc-emb',
      system_prompt: 'ctx',
      is_active: true,
      auto_reply_enabled: true,
      auto_reply_max_per_conversation: 4,
      handoff_agent_id: null,
    }
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      configured: true,
      ai_mode: 'platform',
      platform_available: true,
      has_key: false,
      has_embeddings_key: true,
      system_prompt: 'ctx',
      is_active: true,
      auto_reply_enabled: true,
      auto_reply_max_per_conversation: 4,
    })
    expect(res.body).not.toHaveProperty('provider')
    expect(res.body).not.toHaveProperty('model')
    expect(res.body).not.toHaveProperty('base_url')
    expect(res.body).not.toHaveProperty('api_key')
    expect(res.body).not.toHaveProperty('embeddings_api_key')
    const wire = JSON.stringify(res.body)
    expect(wire).not.toContain('nan-canary-key')
    expect(wire).not.toContain('secret-platform.example')
    expect(wire).not.toContain('enc-emb')
  })

  it('BYOK row returns its own fields and only a has_key flag', async () => {
    h.stored = {
      ai_mode: 'byok',
      provider: 'openai',
      model: 'gpt-x',
      base_url: null,
      api_key: 'enc-byok-key',
      embeddings_api_key: null,
      system_prompt: null,
      is_active: true,
      auto_reply_enabled: false,
      auto_reply_max_per_conversation: 3,
      handoff_agent_id: null,
    }
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      configured: true,
      ai_mode: 'byok',
      platform_available: false,
      has_key: true,
      has_embeddings_key: false,
      provider: 'openai',
      model: 'gpt-x',
      base_url: null,
    })
    expect(JSON.stringify(res.body)).not.toContain('enc-byok-key')
    expect(res.body).not.toHaveProperty('api_key')
    expect(res.body).not.toHaveProperty('embeddings_api_key')
  })
})
