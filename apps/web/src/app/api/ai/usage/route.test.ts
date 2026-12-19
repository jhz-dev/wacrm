import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  since: null as string | null,
  ranges: [] as [number, number][],
  admin: null as unknown,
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
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: {
      from: () => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          gte: (_col: string, value: string) => {
            h.since = value
            return chain
          },
          order: () => chain,
          range: async (from: number, to: number) => {
            h.ranges.push([from, to])
            const end = Math.min(to + 1, from + 1000)
            return { data: h.rows.slice(from, end), error: null }
          },
        }
        return chain
      },
    },
  }),
  toErrorResponse: () => ({ body: { error: 'error' }, status: 500 }),
}))

vi.mock('@/lib/billing/admin-client', () => ({
  supabaseAdmin: () => h.admin,
}))

import { createFakeDb } from '@/lib/flows/fake-db.test-helper'
import { currentPeriodKey } from '@/lib/billing/usage'
import { GET } from './route'

type QuotaBody = {
  period: string
  plan_id: string | null
  plan_name: string | null
  enforcement_enabled: boolean
  fair_use: boolean
  renewal_period: string
  plan_max_per_conversation: number | null
  max_per_conversation_override: number | null
  can_override_max_per_conversation: boolean
  limits: {
    ai_messages_mo: number | null
    ai_conversations_mo: number | null
    ai_max_per_conversation: number | null
  }
  usage: {
    ai_messages: number
    ai_conversations: number
    per_conversation: {
      conversation_id: string
      replies: number
      limit: number | null
      remaining: number | null
    } | null
  }
  remaining: {
    ai_messages: number | null
    ai_conversations: number | null
  }
  addons: {
    ai_conversations_remaining: number
    active_packs: {
      purchase_id: string
      pack_id: string
      quantity: number
      remaining: number
      expires_at: string
    }[]
  }
  status: {
    messages_exhausted: boolean
    conversations_exhausted: boolean
    exhausted: boolean
  }
}

type UsageBody = {
  truncated: boolean
  time_zone: string
  totals: {
    calls: number
    total_tokens: number
    cost_usd: number
    cost_cop: number
    fallback_calls: number
  }
  by_model: {
    model: string
    provider: string
    provider_used: string | null
    calls: number
    tokens: number
    cost_usd: number
    cost_cop: number
    fallback_calls: number
  }[]
  daily: { date: string; tokens: number; calls: number }[]
  quota: QuotaBody
}

function get(query: string) {
  return GET(new Request(`http://t/api/ai/usage?${query}`)) as unknown as Promise<{
    status: number
    body: UsageBody
  }>
}

function row(createdAt: string, tokens = 10) {
  return {
    created_at: createdAt,
    mode: 'draft',
    provider: 'openai',
    model: 'gpt-test',
    prompt_tokens: tokens,
    completion_tokens: 0,
    total_tokens: tokens,
  }
}

function seedAdmin(overrides: Partial<Record<string, Record<string, unknown>[]>> = {}) {
  const period = currentPeriodKey()
  return createFakeDb({
    subscriptions: [
      {
        id: 'sub-1',
        account_id: 'acc-1',
        plan_id: 'starter',
        status: 'active',
      },
      {
        id: 'sub-2',
        account_id: 'acc-2',
        plan_id: 'business',
        status: 'active',
      },
    ],
    plans: [
      {
        id: 'starter',
        name: 'Starter',
        ai_conversations_mo: 30,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
      },
      {
        id: 'business',
        name: 'Business',
        ai_conversations_mo: null,
        ai_messages_mo: 10000,
        ai_max_per_conversation: 10,
      },
    ],
    accounts: [
      { id: 'acc-1', ai_max_per_conversation_override: null },
      { id: 'acc-2', ai_max_per_conversation_override: 25 },
    ],
    usage_counters: [
      { account_id: 'acc-1', period, metric: 'ai_messages', used: 42 },
      { account_id: 'acc-2', period, metric: 'ai_messages', used: 999 },
    ],
    ai_conversation_usage: [
      { account_id: 'acc-1', conversation_id: 'conv-1', period, replies: 7 },
      { account_id: 'acc-2', conversation_id: 'conv-other', period, replies: 50 },
    ],
    conversations: [
      { id: 'conv-1', account_id: 'acc-1', ai_reply_count: 999 },
      { id: 'conv-other', account_id: 'acc-2', ai_reply_count: 999 },
    ],
    ...overrides,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-05-18T12:00:00Z'))
  h.rows = []
  h.since = null
  h.ranges = []
  h.admin = seedAdmin()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/ai/usage', () => {
  it('buckets days in the caller time zone', async () => {
    h.rows = [row('2026-05-18T03:00:00Z')]
    const la = await get('days=2&tz=America/Los_Angeles')
    expect(la.body.time_zone).toBe('America/Los_Angeles')
    expect(h.since).toBe('2026-05-17T07:00:00.000Z')
    expect(la.body.daily).toEqual([
      { date: '2026-05-17', tokens: 10, calls: 1 },
      { date: '2026-05-18', tokens: 0, calls: 0 },
    ])

    const utc = await get('days=2')
    expect(utc.body.time_zone).toBe('UTC')
    expect(utc.body.daily[1]).toEqual({ date: '2026-05-18', tokens: 10, calls: 1 })
  })

  it('falls back to UTC for an invalid zone', async () => {
    const res = await get('days=2&tz=Mars/Olympus')
    expect(res.body.time_zone).toBe('UTC')
  })

  it('aggregates estimated cost, fallback calls and provider attribution, tolerating legacy null rows', async () => {
    h.rows = [
      {
        ...row('2026-05-18T10:00:00Z', 30),
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        source: 'platform',
        provider_used: 'openrouter',
        fallback_used: false,
        cost_usd: 0.001,
        cost_cop: 3.5,
        usd_cop_rate: 3500,
      },
      {
        ...row('2026-05-18T10:01:00Z', 20),
        provider: 'openai_compatible',
        model: 'mistral-small-latest',
        source: 'platform',
        provider_used: 'mistral',
        fallback_used: true,
        cost_usd: '0.0005',
        cost_cop: '1.75',
        usd_cop_rate: '3500',
      },
      // Legacy row without 095 columns.
      row('2026-05-18T10:02:00Z', 10),
    ]
    const res = await get('days=1')
    expect(res.body.totals).toMatchObject({
      calls: 3,
      total_tokens: 60,
      cost_usd: 0.0015,
      cost_cop: 5.25,
      fallback_calls: 1,
    })
    const deepseek = res.body.by_model.find(
      (m) => m.model === 'deepseek/deepseek-v4-flash',
    )
    expect(deepseek).toMatchObject({
      provider: 'openai_compatible',
      provider_used: 'openrouter',
      cost_usd: 0.001,
      cost_cop: 3.5,
      fallback_calls: 0,
    })
    const mistral = res.body.by_model.find(
      (m) => m.model === 'mistral-small-latest',
    )
    expect(mistral).toMatchObject({
      provider_used: 'mistral',
      cost_usd: 0.0005,
      cost_cop: 1.75,
      fallback_calls: 1,
    })
    const legacy = res.body.by_model.find((m) => m.model === 'gpt-test')
    expect(legacy).toMatchObject({
      provider_used: null,
      cost_usd: 0,
      cost_cop: 0,
      fallback_calls: 0,
    })
  })

  it('aggregates template_prefill usage separately from auto-reply and drafts', async () => {
    h.rows = [
      row('2026-05-18T10:00:00Z', 10),
      { ...row('2026-05-18T10:01:00Z', 15), mode: 'template_prefill' },
      { ...row('2026-05-18T10:02:00Z', 20), mode: 'auto_reply' },
    ]
    const res = await get('days=1')
    expect(res.body.totals.calls).toBe(3)
    expect(res.body.totals.total_tokens).toBe(45)
    const modes = (res.body as unknown as {
      by_mode: Record<string, { calls: number; tokens: number }>
    }).by_mode
    expect(modes).toEqual({
      auto_reply: { calls: 1, tokens: 20 },
      draft: { calls: 1, tokens: 10 },
      template_prefill: { calls: 1, tokens: 15 },
    })
  })

  it('returns zero cost/fallback totals for legacy rows only', async () => {
    h.rows = [row('2026-05-18T10:00:00Z')]
    const res = await get('days=1')
    expect(res.body.totals).toMatchObject({
      cost_usd: 0,
      cost_cop: 0,
      fallback_calls: 0,
    })
  })

  it('pages past the 1000-row response cap', async () => {
    h.rows = Array.from({ length: 2500 }, () => row('2026-05-18T10:00:00Z', 1))
    const res = await get('days=1')
    expect(res.body.totals.calls).toBe(2500)
    expect(res.body.truncated).toBe(false)
    expect(h.ranges.length).toBeGreaterThan(2)
  })

  it('flags truncation once the row cap is exceeded', async () => {
    h.rows = Array.from({ length: 10_050 }, () => row('2026-05-18T10:00:00Z', 1))
    const res = await get('days=1')
    expect(res.body.truncated).toBe(true)
    expect(res.body.totals.calls).toBe(10_000)
  })

  it('returns plan limits and current-period usage scoped to the session account', async () => {
    const res = await get('days=1')
    expect(res.status).toBe(200)
    expect(res.body.quota).toMatchObject({
      period: '2026-05-01',
      renewal_period: '2026-05-01',
      plan_id: 'starter',
      plan_name: 'Starter',
      fair_use: false,
      plan_max_per_conversation: 10,
      max_per_conversation_override: null,
      can_override_max_per_conversation: false,
      limits: {
        ai_messages_mo: null,
        ai_conversations_mo: 30,
        ai_max_per_conversation: 10,
      },
      usage: {
        ai_messages: 42,
        ai_conversations: 1,
        per_conversation: null,
      },
      remaining: { ai_messages: null, ai_conversations: 29 },
      status: {
        messages_exhausted: false,
        conversations_exhausted: false,
        exhausted: false,
      },
    })
    // Other account counters/conversation rows never leak into the response.
    const wire = JSON.stringify(res.body.quota)
    expect(wire).not.toContain('acc-2')
    expect(wire).not.toContain('999')
    expect(wire).not.toContain('conv-other')
  })

  it('returns per-conversation replies/remaining only for a conversation of the account', async () => {
    const own = await get('days=1&conversation_id=conv-1')
    expect(own.body.quota.usage.per_conversation).toEqual({
      conversation_id: 'conv-1',
      replies: 7,
      limit: 10,
      remaining: 3,
    })

    const foreign = await get('days=1&conversation_id=conv-other')
    expect(foreign.body.quota.usage.per_conversation).toBeNull()
  })

  it('exposes Business fair-use (unlimited conversations, internal message cap)', async () => {
    const period = currentPeriodKey()
    h.admin = seedAdmin({
      subscriptions: [
        {
          id: 'sub-3',
          account_id: 'acc-1',
          plan_id: 'business',
          status: 'active',
        },
      ],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 120 },
      ],
      ai_conversation_usage: [],
    })
    const res = await get('days=1')
    expect(res.body.quota.fair_use).toBe(true)
    expect(res.body.quota.can_override_max_per_conversation).toBe(true)
    expect(res.body.quota.limits).toEqual({
      ai_messages_mo: 10000,
      ai_conversations_mo: null,
      ai_max_per_conversation: 10,
    })
    expect(res.body.quota.remaining.ai_conversations).toBeNull()
  })

  it('includes paid unexpired AI add-on packs from any purchase period in quota.addons and sums them into remaining', async () => {
    const period = currentPeriodKey()
    h.admin = seedAdmin({
      ai_addon_purchases: [
        {
          id: 'pur-1',
          account_id: 'acc-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 7,
          status: 'paid',
          period: '2026-04-01',
          expires_at: '2099-01-01T00:00:00.000Z',
          paid_at: '2026-05-01T00:00:00.000Z',
        },
        {
          id: 'pur-2',
          account_id: 'acc-2',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 9,
          status: 'paid',
          period,
          expires_at: '2099-01-01T00:00:00.000Z',
          paid_at: '2026-05-01T00:00:00.000Z',
        },
      ],
    })
    const res = await get('days=1')
    expect(res.body.quota.addons).toEqual({
      ai_conversations_remaining: 7,
      active_packs: [
        {
          purchase_id: 'pur-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 7,
          expires_at: '2099-01-01T00:00:00.000Z',
        },
      ],
    })
    expect(res.body.quota.remaining.ai_conversations).toBe(36)
    expect(JSON.stringify(res.body.quota)).not.toContain('pur-2')
  })

  it('applies the Business per-account override to effective limits only for Business', async () => {
    const period = currentPeriodKey()
    h.admin = seedAdmin({
      subscriptions: [
        {
          id: 'sub-3',
          account_id: 'acc-1',
          plan_id: 'business',
          status: 'active',
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: 35 }],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 120 },
      ],
      ai_conversation_usage: [],
    })
    const res = await get('days=1')
    expect(res.body.quota.max_per_conversation_override).toBe(35)
    expect(res.body.quota.limits.ai_max_per_conversation).toBe(35)
    expect(res.body.quota.plan_max_per_conversation).toBe(10)

    // Starter ignores the same kind of stored override.
    h.admin = seedAdmin({
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: 35 }],
    })
    const starter = await get('days=1')
    expect(starter.body.quota.can_override_max_per_conversation).toBe(false)
    expect(starter.body.quota.limits.ai_max_per_conversation).toBe(10)
  })
})
