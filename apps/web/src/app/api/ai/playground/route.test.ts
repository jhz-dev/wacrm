import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig, type ChatMessage } from '@/lib/ai/types'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  runAgentTurn: vi.fn(),
  logAiUsage: vi.fn(),
  incrementUsage: vi.fn(),
  updateConversationMemory: vi.fn(),
  generateReply: vi.fn(),
  supabase: { tag: 'ssr-db' },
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
  },
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/ai/pipeline', () => ({ runAgentTurn: h.runAgentTurn }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.logAiUsage }))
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
    source: 'platform',
    systemPrompt: null,
    isActive: false,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/playground', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

function turnResult(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'playground',
    text: '¡Hola! ¿En qué puedo ayudarte?',
    handoff: false,
    needsReview: false,
    reason: 'completed',
    usage: null,
    provider: 'openai_compatible',
    source: 'platform',
    model: 'deepseek-v4-flash',
    fallbackUsed: false,
    toolsEnabled: false,
    guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.runAgentTurn.mockResolvedValue(turnResult())
})

describe('POST /api/ai/playground — runAgentTurn wiring (S6b)', () => {
  it('runs the shared pipeline in stateless playground mode with requireActive:false', async () => {
    const transcript: ChatMessage[] = [
      { role: 'user', content: 'Hola' },
      { role: 'assistant', content: '¡Hola!' },
      { role: 'user', content: '¿Cuánto cuesta?' },
    ]

    const res = await post({ messages: transcript })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      reply: '¡Hola! ¿En qué puedo ayudarte?',
      handoff: false,
      needsReview: false,
    })
    expect(h.loadAiConfig).toHaveBeenCalledWith(h.supabase, 'acct-1', {
      requireActive: false,
    })
    expect(h.runAgentTurn).toHaveBeenCalledWith({
      db: h.supabase,
      accountId: 'acct-1',
      mode: 'playground',
      config: expect.objectContaining({ source: 'platform' }),
      messagesOverride: transcript,
    })
    // Stateless: no conversationId/contactId supplied to the pipeline.
    const args = h.runAgentTurn.mock.calls[0][0] as Record<string, unknown>
    expect(args).not.toHaveProperty('conversationId')
    expect(args).not.toHaveProperty('contactId')
  })

  it('filters invalid turns and keeps only the last 20 messages', async () => {
    const raw = Array.from({ length: 25 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn-${i}`,
    }))
    raw.push({ role: 'system', content: 'ignored' } as unknown as {
      role: string
      content: string
    })
    raw.push({ role: 'user', content: '   ' })

    await post({ messages: raw })

    const args = h.runAgentTurn.mock.calls[0][0] as {
      messagesOverride: ChatMessage[]
    }
    expect(args.messagesOverride).toHaveLength(20)
    expect(args.messagesOverride[0]).toEqual({
      role: 'assistant',
      content: 'turn-5',
    })
    expect(args.messagesOverride[19]).toEqual({
      role: 'user',
      content: 'turn-24',
    })
  })

  it('surfaces handoff/needsReview when the price guardrail withholds the reply', async () => {
    h.runAgentTurn.mockResolvedValue(
      turnResult({
        text: '',
        handoff: true,
        needsReview: true,
        reason: 'unsupported_price',
      }),
    )

    const res = await post({ messages: [{ role: 'user', content: '¿precio?' }] })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ reply: '', handoff: true, needsReview: true })
  })

  it('does not touch quota, memory, tools, or direct generation', async () => {
    await post({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(h.incrementUsage).not.toHaveBeenCalled()
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.logAiUsage).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('rejects an empty transcript with 400 without calling the pipeline', async () => {
    const res = await post({ messages: [{ role: 'user', content: '   ' }] })

    expect(res.status).toBe(400)
    expect(h.runAgentTurn).not.toHaveBeenCalled()
  })

  it('rejects a missing messages field with 400', async () => {
    const res = await post({})

    expect(res.status).toBe(400)
    expect(h.runAgentTurn).not.toHaveBeenCalled()
  })

  it('returns 400 ai_not_configured when there is no platform/BYOK config', async () => {
    h.loadAiConfig.mockResolvedValue(null)

    const res = await post({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'ai_not_configured' })
    expect(h.runAgentTurn).not.toHaveBeenCalled()
  })

  it('surfaces decrypt failures distinctly without calling the pipeline', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loadAiConfig.mockRejectedValue(new Error('bad decrypt'))

    const res = await post({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'key_decrypt_failed' })
    expect(h.runAgentTurn).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('maps providers_unavailable to 503 JSON without crashing', async () => {
    h.runAgentTurn.mockRejectedValue(
      new AiError('All platform AI providers are unavailable.', {
        code: 'providers_unavailable',
        status: 503,
      }),
    )
    const res = await post({ messages: [{ role: 'user', content: 'Hola' }] })
    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'providers_unavailable' })
  })
})
