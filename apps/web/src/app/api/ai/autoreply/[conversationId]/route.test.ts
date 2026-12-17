import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '@/lib/flows/fake-db.test-helper'
import { currentPeriodKey } from '@/lib/billing/usage'
import enMessages from '../../../../../../messages/en.json'

const h = vi.hoisted(() => ({
  accountId: 'acc-1',
  userId: 'user-1',
  conv: null as Record<string, unknown> | null,
  updates: [] as Record<string, unknown>[],
  admin: null as unknown,
  rateAllowed: true,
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
    accountId: h.accountId,
    userId: h.userId,
    role: 'agent',
    supabase: {
      from: () => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: h.conv, error: null }),
          update: (payload: Record<string, unknown>) => {
            h.updates.push(payload)
            return chain
          },
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ data: null, error: null }).then(resolve),
        }
        return chain
      },
    },
  }),
  toErrorResponse: () => ({ body: { error: 'error' }, status: 500 }),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: h.rateAllowed }),
  rateLimitResponse: () => ({ body: { error: 'rate' }, status: 429 }),
  RATE_LIMITS: { send: { limit: 10, windowMs: 60_000 } },
}))

vi.mock('@/lib/billing/admin-client', () => ({
  supabaseAdmin: () => h.admin,
}))

import { PATCH, POST } from './route'
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from '@/lib/feature-flags/server'

type Res = { status: number; body: Record<string, unknown> }

function seedAdmin({
  messagesUsed = 0,
  conversationReplies = null as number | null,
  extraConversationRows = 0,
  conversationsUsed = 0,
  conversationQuotaRows = [] as Record<string, unknown>[],
  addonPurchases = [] as Record<string, unknown>[],
  maxConversations = 1000,
} = {}) {
  const period = currentPeriodKey()
  const usageRows = [
    ...(conversationReplies === null
      ? []
      : [
          {
            account_id: 'acc-1',
            conversation_id: 'conv-1',
            period,
            replies: conversationReplies,
          },
        ]),
    ...Array.from({ length: extraConversationRows }, (_, i) => ({
      account_id: 'acc-1',
      conversation_id: `conv-extra-${i}`,
      period,
      replies: 1,
    })),
  ]
  return createFakeDb({
    subscriptions: [
      {
        id: 'sub-1',
        account_id: 'acc-1',
        plan_id: 'starter',
        status: 'active',
      },
    ],
    plans: [
      {
        id: 'starter',
        name: 'Starter',
        modules: ['crm_ai'],
        max_agents: 2,
        max_conversations_mo: maxConversations,
        price_cop_monthly: 90000,
        price_cop_yearly: null,
        ai_conversations_mo: 30,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
      },
    ],
    usage_counters: [
      { account_id: 'acc-1', period, metric: 'ai_messages', used: messagesUsed },
      {
        account_id: 'acc-1',
        period,
        metric: 'conversations',
        used: conversationsUsed,
      },
    ],
    ai_conversation_usage: usageRows,
    conversation_quota_usage: conversationQuotaRows,
    ai_addon_purchases: addonPurchases,
    conversations: [{ id: 'conv-1', account_id: 'acc-1' }],
  })
}

function call(
  handler: typeof POST,
  body: Record<string, unknown>,
): Promise<Res> {
  return handler(
    new Request('http://t/api/ai/autoreply/conv-1', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }),
    { params: Promise.resolve({ conversationId: 'conv-1' }) },
  ) as unknown as Promise<Res>
}

beforeEach(() => {
  __resetFeatureFlagsCacheForTests()
  __setFeatureFlagForTests('ai_quota_enforcement', true)
  h.conv = {
    id: 'conv-1',
    ai_disable_reason: null,
    ai_quota_paused_period: null,
  }
  h.updates = []
  h.admin = seedAdmin()
  h.rateAllowed = true
})

afterEach(() => {
  __resetFeatureFlagsCacheForTests()
  vi.unstubAllEnvs()
})

describe('POST /api/ai/autoreply/[conversationId] — monthly quota enforcement', () => {
  it('rejects resume with 409 while the thread is quota-paused in the current period and quota is still exhausted', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'quota',
      ai_quota_paused_period: currentPeriodKey(),
    }
    h.admin = seedAdmin({ conversationReplies: 10 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe(enMessages.Api.ai.quotaResumeBlocked)
    expect(h.updates).toEqual([])
  })

  it('resumes a current-period quota pause when an AI add-on pack covers the quota', async () => {
    const period = currentPeriodKey()
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'quota',
      ai_quota_paused_period: period,
    }
    h.admin = seedAdmin({
      extraConversationRows: 30,
      addonPurchases: [
        {
          id: 'pur-1',
          account_id: 'acc-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 10,
          status: 'paid',
          period: '2026-11-01',
          expires_at: '2099-01-01T00:00:00.000Z',
          paid_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toEqual([
      {
        ai_autoreply_disabled: false,
        assigned_agent_id: null,
        ai_handoff_summary: null,
        ai_disable_reason: null,
        ai_quota_paused_period: null,
      },
    ])
    expect(h.updates[0]).not.toHaveProperty('ai_reply_count')
  })

  it('rejects resume with 409 when the per-conversation monthly cap is exhausted', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({ conversationReplies: 10 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe(enMessages.Api.ai.quotaResumeBlocked)
    expect(h.updates).toEqual([])
  })

  it('rejects resume with 409 when the account conversations cap is exhausted for an uncounted thread', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'manual',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({ extraConversationRows: 30 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe(enMessages.Api.ai.quotaResumeBlocked)
    expect(h.updates).toEqual([])
  })

  it('allows resume when the conversations cap is full but this thread is already counted', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({ conversationReplies: 2, extraConversationRows: 29 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toHaveLength(1)
  })

  it('rejects resume with 409 when the conversation is blocked by the monthly conversation quota', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({
      maxConversations: 1,
      conversationQuotaRows: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period: currentPeriodKey(),
          within_quota: false,
        },
        {
          account_id: 'acc-1',
          conversation_id: 'conv-other',
          period: currentPeriodKey(),
          within_quota: true,
        },
      ],
    })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe(enMessages.Api.ai.quotaResumeBlocked)
    expect(h.updates).toEqual([])
  })

  it('allows resume of a blocked conversation once an upgrade leaves free capacity', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({
      conversationQuotaRows: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period: currentPeriodKey(),
          within_quota: false,
        },
      ],
    })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toHaveLength(1)
  })

  it('allows resume when the conversation row is within the monthly conversation quota', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({
      conversationQuotaRows: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period: currentPeriodKey(),
          within_quota: true,
        },
      ],
    })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toHaveLength(1)
  })

  it('rejects resume with 409 when the conversation has no row yet and the monthly conversation limit is full', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    h.admin = seedAdmin({ conversationsUsed: 1000 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe(enMessages.Api.ai.quotaResumeBlocked)
    expect(h.updates).toEqual([])
  })

  it('resumes a handoff pause without touching monthly counters', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
    }
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toEqual([
      {
        ai_autoreply_disabled: false,
        assigned_agent_id: null,
        ai_handoff_summary: null,
        ai_disable_reason: null,
        ai_quota_paused_period: null,
      },
    ])
    expect(h.updates[0]).not.toHaveProperty('ai_reply_count')
  })

  it('resumes a quota pause from a previous period now that quota is available', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'quota',
      ai_quota_paused_period: '2020-01-01',
    }
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({
      ai_autoreply_disabled: false,
      ai_disable_reason: null,
      ai_quota_paused_period: null,
      assigned_agent_id: null,
    })
    expect(h.updates[0]).not.toHaveProperty('ai_reply_count')
  })

  it('legacy flag off keeps resetting ai_reply_count on resume even if quota is exhausted', async () => {
    __setFeatureFlagForTests('ai_quota_enforcement', false)
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'quota',
      ai_quota_paused_period: currentPeriodKey(),
    }
    h.admin = seedAdmin({ conversationReplies: 10 })
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
      ai_disable_reason: null,
      ai_quota_paused_period: null,
    })
  })

  it('pausing sets manual reason and clears the quota pause period', async () => {
    const res = await call(POST, { paused: true, assign_to_me: true })
    expect(res.status).toBe(200)
    expect(h.updates).toEqual([
      {
        ai_autoreply_disabled: true,
        ai_disable_reason: 'manual',
        ai_quota_paused_period: null,
        assigned_agent_id: 'user-1',
      },
    ])
  })

  it('returns 404 when the conversation is not in the caller account', async () => {
    h.conv = null
    const res = await call(POST, { paused: false })
    expect(res.status).toBe(404)
    expect(h.updates).toEqual([])
  })

  it('PATCH alias behaves like POST', async () => {
    h.conv = {
      id: 'conv-1',
      ai_disable_reason: 'manual',
      ai_quota_paused_period: null,
    }
    const res = await call(PATCH, { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toHaveLength(1)
  })
})
