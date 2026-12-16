import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  runAgentTurn: vi.fn(),
  logAiUsage: vi.fn(),
  incrementUsage: vi.fn(),
  updateConversationMemory: vi.fn(),
  generateReply: vi.fn(),
  admin: { tag: 'admin-db' },
  supabase: { tag: 'ssr-db', from: vi.fn() },
  conversationResult: {
    data: { id: 'conv-1', contact_id: 'contact-1' } as {
      id: string
      contact_id?: string | null
    } | null,
    error: null as { message: string } | null,
  },
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'agent',
    supabase: h.supabase,
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => ({ body: { error: 'rate' }, status: 429 }),
  RATE_LIMITS: {
    aiDraft: { limit: 30, windowMs: 60_000 },
    aiDraftAccount: { limit: 100, windowMs: 60_000 },
  },
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/ai/pipeline', () => ({ runAgentTurn: h.runAgentTurn }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => h.admin,
}))
vi.mock('@/lib/billing/usage', () => ({ incrementUsage: h.incrementUsage }))
vi.mock('@/lib/ai/memory', () => ({
  updateConversationMemory: h.updateConversationMemory,
}))
vi.mock('@/lib/ai/generate', () => ({ generateReply: h.generateReply }))

import { POST } from './route'

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    source: 'byok',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function makeSupabaseFrom() {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    maybeSingle: vi.fn(() =>
      Promise.resolve({
        data: h.conversationResult.data,
        error: h.conversationResult.error,
      }),
    ),
  }
  return vi.fn(() => chain)
}

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/draft', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

function turnResult(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'draft',
    text: 'Hola, ¿en qué ayudarte?',
    handoff: false,
    needsReview: false,
    reason: 'completed',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    provider: 'anthropic',
    providerName: 'mistral',
    source: 'platform',
    model: 'fallback-model',
    fallbackUsed: true,
    toolsEnabled: false,
    guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.supabase.from = makeSupabaseFrom()
  h.conversationResult.data = { id: 'conv-1', contact_id: 'contact-1' }
  h.conversationResult.error = null
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.runAgentTurn.mockResolvedValue(turnResult())
})

describe('POST /api/ai/draft — runAgentTurn wiring (S6b)', () => {
  it('runs the shared pipeline in draft mode and returns the additive flags', async () => {
    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      draft: 'Hola, ¿en qué ayudarte?',
      handoff: false,
      needsReview: false,
    })
    expect(h.runAgentTurn).toHaveBeenCalledTimes(1)
    expect(h.runAgentTurn).toHaveBeenCalledWith({
      db: h.supabase,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      config: expect.objectContaining({ model: 'gpt-test' }),
    })
    // Config loading stays as before (requireActive default true).
    expect(h.loadAiConfig).toHaveBeenCalledWith(h.supabase, 'acct-1')
  })

  it('logs usage with the actual pipeline attribution (fallback aware)', async () => {
    await post({ conversation_id: 'conv-1' })

    expect(h.logAiUsage).toHaveBeenCalledWith(h.admin, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      mode: 'draft',
      provider: 'anthropic',
      model: 'fallback-model',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      source: 'platform',
      providerUsed: 'mistral',
      fallbackUsed: true,
    })
  })

  it('does not touch quota, memory, or call generateReply directly', async () => {
    await post({ conversation_id: 'conv-1' })

    expect(h.incrementUsage).not.toHaveBeenCalled()
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('surfaces handoff/needsReview when the price guardrail withholds a draft', async () => {
    h.runAgentTurn.mockResolvedValue(
      turnResult({
        text: '',
        handoff: true,
        needsReview: true,
        reason: 'unsupported_price',
        guardrail: {
          triggered: true,
          retried: true,
          offendingAmounts: ['99000'],
        },
      }),
    )

    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      draft: '',
      handoff: true,
      needsReview: true,
    })
  })

  it('keeps the 400 no_messages response when the thread has nothing to draft from', async () => {
    h.runAgentTurn.mockResolvedValue(
      turnResult({ text: '', reason: 'no_messages', usage: null }),
    )

    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'no_messages' })
    expect(h.logAiUsage).not.toHaveBeenCalled()
  })

  it('returns 404 when the conversation is not visible to the account (RLS scoping)', async () => {
    h.conversationResult.data = null

    const res = await post({ conversation_id: 'conv-other' })

    expect(res.status).toBe(404)
    expect(h.runAgentTurn).not.toHaveBeenCalled()
  })

  it('returns 400 ai_not_configured without invoking the pipeline', async () => {
    h.loadAiConfig.mockResolvedValue(null)

    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'ai_not_configured' })
    expect(h.runAgentTurn).not.toHaveBeenCalled()
  })

  it('surfaces decrypt failures distinctly without invoking the pipeline', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loadAiConfig.mockRejectedValue(new Error('bad decrypt'))

    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'key_decrypt_failed' })
    expect(h.runAgentTurn).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('works with a platform config even when auto-reply is disabled', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        source: 'platform',
        provider: 'openai_compatible',
        model: 'deepseek-v4-flash',
        autoReplyEnabled: false,
      }),
    )

    const res = await post({ conversation_id: 'conv-1' })

    expect(res.status).toBe(200)
    expect(h.runAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'draft',
        config: expect.objectContaining({
          source: 'platform',
          autoReplyEnabled: false,
        }),
      }),
    )
  })

  it('maps controlled total failure (providers_unavailable) to 503 JSON', async () => {
    h.runAgentTurn.mockRejectedValue(
      new AiError('All platform AI providers are unavailable.', {
        code: 'providers_unavailable',
        status: 503,
      }),
    )
    const res = await post({ conversation_id: 'conv-1' })
    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'providers_unavailable' })
  })
})
