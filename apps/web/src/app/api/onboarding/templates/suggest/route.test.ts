import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'agent' as 'viewer' | 'agent' | 'admin' | 'owner',
  unauthenticated: false,
  accountId: 'acct-1',
  userId: 'user-1',
  accountName: 'Panadería Luna',
  onboardingState: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  catalogNames: [] as { name: string }[],
  templateNames: [] as { name: string }[],
  aiConfig: { provider: 'openai_compatible', model: 'test' } as unknown,
  generated: {
    ok: true as const,
    items: [
      {
        slug: 'recordatorio_cita',
        name: 'recordatorio_cita',
        title: 'Recordatorio de cita',
        description: 'Recuerda la cita',
        category: 'Utility' as const,
        language: 'es_CO',
        body_text: 'Hola {{1}}, tu cita es {{2}}.',
        sample_values: { body: ['Ana', 'viernes'] },
      },
    ],
  } as unknown,
}))

function makeAdmin() {
  return {
    from: vi.fn((table: string) => {
      if (table === 'accounts') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: {
                  name: h.accountName,
                  onboarding_state: h.onboardingState,
                },
                error: null,
              })),
            })),
          })),
          update: vi.fn((patch: Record<string, unknown>) => ({
            eq: vi.fn(async () => {
              h.updates.push(patch)
              h.onboardingState = (patch.onboarding_state ?? {}) as Record<
                string,
                unknown
              >
              return { error: null }
            }),
          })),
        }
      }
      if (table === 'template_catalog' || table === 'message_templates') {
        const rows =
          table === 'template_catalog' ? h.catalogNames : h.templateNames
        const b: Record<string, unknown> = {}
        b.select = vi.fn(() => b)
        b.eq = vi.fn(() => b)
        b.then = (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: rows, error: null }).then(resolve)
        return b
      }
      throw new Error(`unexpected table: ${table}`)
    }),
  }
}

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => makeAdmin(),
}))

vi.mock('@/lib/ai/platform', () => ({
  loadPlatformAiConfig: vi.fn(() => h.aiConfig),
}))

vi.mock('@/lib/ai/template-suggestions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/template-suggestions')>()
  return {
    ...actual,
    generateTemplateSuggestions: vi.fn(async () => h.generated),
  }
})

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>()
  return {
    ...actual,
    requireRole: vi.fn(async () => {
      if (h.unauthenticated) throw new actual.UnauthorizedError()
      return {
        userId: h.userId,
        accountId: h.accountId,
        role: h.role,
        account: { id: h.accountId, name: h.accountName },
        supabase: {},
      }
    }),
  }
})

import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { POST } from './route'

function post(body: unknown = { locale: 'es' }) {
  return POST(
    new Request('http://t/api/onboarding/templates/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.unauthenticated = false
  h.accountId = 'acct-1'
  h.accountName = 'Panadería Luna'
  h.onboardingState = {
    vertical: 'shop',
    businessDescription: 'Pan artesanal',
  }
  h.updates = []
  h.catalogNames = []
  h.templateNames = []
  h.aiConfig = { provider: 'openai_compatible', model: 'test' }
  h.generated = {
    ok: true,
    items: [
      {
        slug: 'recordatorio_cita',
        name: 'recordatorio_cita',
        title: 'Recordatorio de cita',
        description: 'Recuerda la cita',
        category: 'Utility',
        language: 'es_CO',
        body_text: 'Hola {{1}}, tu cita es {{2}}.',
        sample_values: { body: ['Ana', 'viernes'] },
      },
    ],
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('POST /api/onboarding/templates/suggest', () => {
  it('returns 401 without session and 400 on invalid body', async () => {
    h.unauthenticated = true
    expect((await post()).status).toBe(401)
    h.unauthenticated = false
    expect((await post({ locale: 123 })).status).toBe(400)
    expect(
      (
        await POST(
          new Request('http://t/api/onboarding/templates/suggest', {
            method: 'POST',
            body: '{roto',
          }),
        )
      ).status,
    ).toBe(400)
  })

  it('falls back without context or without AI config', async () => {
    h.onboardingState = {}
    const noContext = await post()
    expect(noContext.status).toBe(200)
    expect(await noContext.json()).toEqual({
      source: 'fallback',
      suggestions: [],
      reason: 'no_context',
    })

    h.onboardingState = { vertical: 'shop' }
    h.aiConfig = null
    const unavailable = await post()
    expect(await unavailable.json()).toEqual({
      source: 'fallback',
      suggestions: [],
      reason: 'ai_unavailable',
    })
    expect(h.updates).toEqual([])
  })

  it('generates, filters reserved names, persists suggestions and returns source ai', async () => {
    h.catalogNames = [{ name: 'recordatorio_cita' }]
    const res = await post()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      source: 'fallback',
      suggestions: [],
      reason: 'generation_failed',
    })

    h.catalogNames = []
    h.templateNames = [{ name: 'otra_plantilla' }]
    const ok = await post()
    const body = await ok.json()
    expect(body.source).toBe('ai')
    expect(body.suggestions.map((s: { name: string }) => s.name)).toEqual([
      'recordatorio_cita',
    ])
    expect(h.updates).toHaveLength(1)
    const state = h.onboardingState.templateSuggestions as {
      language: string
      items: { name: string }[]
    }
    expect(state.language).toBe('es_CO')
    expect(state.items[0].name).toBe('recordatorio_cita')
  })

  it('filters collisions and caches by source hash + language', async () => {
    h.catalogNames = [{ name: 'recordatorio_cita' }]
    h.generated = {
      ok: true,
      items: [
        {
          slug: 'recordatorio_cita',
          name: 'recordatorio_cita',
          title: 'A',
          description: 'A',
          category: 'Utility',
          language: 'es_CO',
          body_text: 'Hola {{1}}',
          sample_values: { body: ['Ana'] },
        },
        {
          slug: 'pedido_listo',
          name: 'pedido_listo',
          title: 'Pedido listo',
          description: 'Avisa que el pedido está listo',
          category: 'Utility',
          language: 'es_CO',
          body_text: 'Hola {{1}}, tu pedido está listo.',
          sample_values: { body: ['Ana'] },
        },
      ],
    }
    const first = await post()
    const firstBody = await first.json()
    expect(firstBody.source).toBe('ai')
    expect(firstBody.suggestions.map((s: { name: string }) => s.name)).toEqual([
      'pedido_listo',
    ])

    const second = await post()
    const secondBody = await second.json()
    expect(secondBody.source).toBe('cached')
    expect(secondBody.suggestions.map((s: { name: string }) => s.name)).toEqual([
      'pedido_listo',
    ])
    expect(h.updates).toHaveLength(1)
  })

  it('returns fallback on generation failure', async () => {
    h.generated = { ok: false, reason: 'generation_failed' }
    const res = await post()
    expect(await res.json()).toEqual({
      source: 'fallback',
      suggestions: [],
      reason: 'generation_failed',
    })
  })
})
