import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '@/lib/flows/fake-db.test-helper'
import { currentPeriodKey } from '@/lib/billing/usage'
import {
  claimAiReplyQuota,
  getAiQuotaSnapshot,
  isQuotaEnforcementEnabled,
  isQuotaExhaustedReason,
  notifyAiQuotaExhausted,
  releaseAiReplyQuota,
} from './quota'

describe('isQuotaEnforcementEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is off unless explicitly true or 1', () => {
    vi.stubEnv('AI_QUOTA_ENFORCEMENT', '')
    expect(isQuotaEnforcementEnabled()).toBe(false)
    vi.stubEnv('AI_QUOTA_ENFORCEMENT', 'false')
    expect(isQuotaEnforcementEnabled()).toBe(false)
    vi.stubEnv('AI_QUOTA_ENFORCEMENT', 'true')
    expect(isQuotaEnforcementEnabled()).toBe(true)
    vi.stubEnv('AI_QUOTA_ENFORCEMENT', '1')
    expect(isQuotaEnforcementEnabled()).toBe(true)
  })
})

describe('claimAiReplyQuota', () => {
  it('normalizes a TABLE RPC array row into the structured claim', async () => {
    const calls: { fn: string; params: Record<string, unknown> }[] = []
    const db = {
      rpc: async (fn: string, params: Record<string, unknown>) => {
        calls.push({ fn, params })
        return {
          data: [
            {
              allowed: true,
              reason: 'allowed',
              period: '2026-12-01',
              messages_used: 9,
              messages_limit: 500,
              conversations_used: 2,
              conversations_limit: 5,
              conversation_replies: 1,
              conversation_limit: 100,
              conversation_counted: true,
            },
          ],
          error: null,
        }
      },
    }
    const claim = await claimAiReplyQuota(db as never, 'acc-1', 'conv-1')
    expect(calls).toEqual([
      {
        fn: 'claim_ai_reply_quota',
        params: { p_account_id: 'acc-1', p_conversation_id: 'conv-1' },
      },
    ])
    expect(claim).toEqual({
      allowed: true,
      reason: 'allowed',
      period: '2026-12-01',
      messages_used: 9,
      messages_limit: 500,
      conversations_used: 2,
      conversations_limit: 5,
      conversation_replies: 1,
      conversation_limit: 100,
      conversation_counted: true,
    })
  })

  it('accepts a bare object row and tolerates NULL limits (unlimited/fair-use)', async () => {
    const db = {
      rpc: async () => ({
        data: {
          allowed: false,
          reason: 'messages_limit',
          period: '2026-12-01',
          messages_used: 10000,
          messages_limit: 10000,
          conversations_used: 3,
          conversations_limit: null,
          conversation_replies: 5,
          conversation_limit: 200,
          conversation_counted: false,
        },
        error: null,
      }),
    }
    const claim = await claimAiReplyQuota(db as never, 'acc-1', 'conv-1')
    expect(claim.allowed).toBe(false)
    expect(claim.reason).toBe('messages_limit')
    expect(claim.conversations_limit).toBeNull()
  })

  it('fails closed on RPC error, missing row, and thrown exception', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const errorDb = {
      rpc: async () => ({ data: null, error: { message: 'boom' } }),
    }
    const err = await claimAiReplyQuota(errorDb as never, 'acc-1', 'conv-1')
    expect(err.allowed).toBe(false)
    expect(err.reason).toBe('error')

    const emptyDb = { rpc: async () => ({ data: [], error: null }) }
    const empty = await claimAiReplyQuota(emptyDb as never, 'acc-1', 'conv-1')
    expect(empty.allowed).toBe(false)
    expect(empty.reason).toBe('error')

    const throwDb = {
      rpc: async () => {
        throw new Error('network')
      },
    }
    const thrown = await claimAiReplyQuota(
      throwDb as never,
      'acc-1',
      'conv-1',
    )
    expect(thrown.allowed).toBe(false)
    expect(thrown.reason).toBe('error')
  })
})

describe('releaseAiReplyQuota', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('calls release_ai_reply_quota with the reservation flags', async () => {
    const calls: { fn: string; params: Record<string, unknown> }[] = []
    const db = {
      rpc: async (fn: string, params: Record<string, unknown>) => {
        calls.push({ fn, params })
        return { data: true, error: null }
      },
    }
    await expect(
      releaseAiReplyQuota(db as never, 'acc-1', 'conv-1', true),
    ).resolves.toBe(true)
    expect(calls).toEqual([
      {
        fn: 'release_ai_reply_quota',
        params: {
          p_account_id: 'acc-1',
          p_conversation_id: 'conv-1',
          p_release_conversation: true,
        },
      },
    ])
  })

  it('swallows errors and exceptions (best-effort)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const errDb = {
      rpc: async () => ({ data: null, error: { message: 'locked' } }),
    }
    await expect(
      releaseAiReplyQuota(errDb as never, 'acc-1', 'conv-1', false),
    ).resolves.toBe(false)
    const throwDb = {
      rpc: async () => {
        throw new Error('down')
      },
    }
    await expect(
      releaseAiReplyQuota(throwDb as never, 'acc-1', 'conv-1', false),
    ).resolves.toBe(false)
  })
})

describe('isQuotaExhaustedReason', () => {
  it('classifies limit reasons as quota exhaustion, gating reasons not', () => {
    expect(isQuotaExhaustedReason('messages_limit')).toBe(true)
    expect(isQuotaExhaustedReason('conversations_limit')).toBe(true)
    expect(isQuotaExhaustedReason('conversation_limit')).toBe(true)
    expect(isQuotaExhaustedReason('disabled')).toBe(false)
    expect(isQuotaExhaustedReason('assigned')).toBe(false)
    expect(isQuotaExhaustedReason('no_plan')).toBe(false)
    expect(isQuotaExhaustedReason('error')).toBe(false)
  })
})

describe('notifyAiQuotaExhausted', () => {
  const period = '2026-12-01'

  it('notifies admins once per account per billing period (deduped)', async () => {
    const tables = {
      notifications: [] as Record<string, unknown>[],
      profiles: [
        { user_id: 'admin-1', account_id: 'acc-1', account_role: 'admin' },
        { user_id: 'owner-1', account_id: 'acc-1', account_role: 'owner' },
        { user_id: 'agent-1', account_id: 'acc-1', account_role: 'agent' },
        { user_id: 'admin-2', account_id: 'acc-2', account_role: 'admin' },
      ],
      accounts: [],
    }
    const db = createFakeDb(tables)

    const first = await notifyAiQuotaExhausted(db as never, 'acc-1', period)
    expect(first).toBe(2)
    expect(tables.notifications).toHaveLength(2)
    expect(tables.notifications.map((n) => n.user_id).sort()).toEqual([
      'admin-1',
      'owner-1',
    ])
    expect(tables.notifications[0]).toMatchObject({
      account_id: 'acc-1',
      type: 'ai_quota_exhausted',
    })

    const second = await notifyAiQuotaExhausted(db as never, 'acc-1', period)
    expect(second).toBe(0)
    expect(tables.notifications).toHaveLength(2)

    // Another account still gets its own alert.
    const other = await notifyAiQuotaExhausted(db as never, 'acc-2', period)
    expect(other).toBe(1)
    expect(
      tables.notifications.filter((n) => n.account_id === 'acc-2'),
    ).toHaveLength(1)
  })

  it('falls back to the account owner when no admin profile exists', async () => {
    const tables = {
      notifications: [] as Record<string, unknown>[],
      profiles: [] as Record<string, unknown>[],
      accounts: [{ id: 'acc-1', owner_user_id: 'owner-9' }],
    }
    const db = createFakeDb(tables)
    const created = await notifyAiQuotaExhausted(db as never, 'acc-1', period)
    expect(created).toBe(1)
    expect(tables.notifications[0]).toMatchObject({
      account_id: 'acc-1',
      user_id: 'owner-9',
      type: 'ai_quota_exhausted',
    })
  })
})

describe('getAiQuotaSnapshot', () => {
  const now = new Date('2026-12-15T12:00:00Z')

  it('resolves plan limits, usage, remaining, status and per-conversation cap', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
      subscriptions: [
        {
          id: 'sub-1',
          account_id: 'acc-1',
          plan_id: 'pro',
          status: 'active',
        },
      ],
      plans: [
        {
          id: 'pro',
          name: 'Pro',
          ai_conversations_mo: 20,
          ai_messages_mo: 2500,
          ai_max_per_conversation: 150,
        },
      ],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 2500 },
        { account_id: 'acc-2', period, metric: 'ai_messages', used: 1 },
      ],
      ai_conversation_usage: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period,
          replies: 12,
        },
      ],
      conversations: [
        { id: 'conv-1', account_id: 'acc-1', ai_reply_count: 999 },
      ],
    })

    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', {
      now,
      conversationId: 'conv-1',
    })
    expect(snap).toMatchObject({
      period,
      plan_id: 'pro',
      plan_name: 'Pro',
      fair_use: false,
      limits: {
        ai_messages_mo: 2500,
        ai_conversations_mo: 20,
        ai_max_per_conversation: 150,
      },
      usage: {
        ai_messages: 2500,
        ai_conversations: 1,
        per_conversation: {
          conversation_id: 'conv-1',
          replies: 12,
          limit: 150,
          remaining: 138,
        },
      },
      remaining: { ai_messages: 0, ai_conversations: 19 },
      status: {
        messages_exhausted: true,
        conversations_exhausted: false,
        exhausted: true,
      },
    })
  })

  it('reads per-conversation replies from the current period, ignoring lifetime ai_reply_count and old periods', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
      subscriptions: [
        {
          id: 'sub-1',
          account_id: 'acc-1',
          plan_id: 'pro',
          status: 'active',
        },
      ],
      plans: [
        {
          id: 'pro',
          name: 'Pro',
          ai_conversations_mo: 20,
          ai_messages_mo: 2500,
          ai_max_per_conversation: 150,
        },
      ],
      usage_counters: [],
      ai_conversation_usage: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-old',
          period: '2026-11-01',
          replies: 150,
        },
      ],
      conversations: [
        {
          id: 'conv-old',
          account_id: 'acc-1',
          ai_reply_count: 150,
        },
      ],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', {
      now,
      conversationId: 'conv-old',
    })
    expect(snap.period).toBe(period)
    expect(snap.usage.per_conversation).toEqual({
      conversation_id: 'conv-old',
      replies: 0,
      limit: 150,
      remaining: 150,
    })
  })

  it('marks Business as fair-use with unlimited conversations and no hard UI cap', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
      subscriptions: [
        {
          id: 'sub-1',
          account_id: 'acc-1',
          plan_id: 'business',
          status: 'active',
        },
      ],
      plans: [
        {
          id: 'business',
          name: 'Business',
          ai_conversations_mo: null,
          ai_messages_mo: 10000,
          ai_max_per_conversation: 200,
        },
      ],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 50 },
      ],
      ai_conversation_usage: [],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.fair_use).toBe(true)
    expect(snap.limits.ai_conversations_mo).toBeNull()
    expect(snap.remaining.ai_conversations).toBeNull()
    expect(snap.remaining.ai_messages).toBe(9950)
  })
})
