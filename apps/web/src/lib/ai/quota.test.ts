import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '@/lib/flows/fake-db.test-helper'
import { currentPeriodKey } from '@/lib/billing/usage'
import {
  claimAiReplyQuota,
  getAiPlanQuota,
  getAiQuotaSnapshot,
  isQuotaEnforcementEnabled,
  isQuotaExhaustedReason,
  notifyAiQuotaExhausted,
  releaseAiReplyQuota,
} from './quota'

describe('isQuotaEnforcementEnabled', () => {
  it('uses the DB flag and falls back to registry default OFF on errors', async () => {
    await expect(
      isQuotaEnforcementEnabled({}, { isEnabled: async () => false }),
    ).resolves.toBe(false)
    await expect(
      isQuotaEnforcementEnabled(
        { accountId: 'acc-1' },
        { isEnabled: async () => true },
      ),
    ).resolves.toBe(true)
    await expect(
      isQuotaEnforcementEnabled(
        {},
        {
          isEnabled: async () => {
            throw new Error('db down')
          },
        },
      ),
    ).resolves.toBe(false)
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
              messages_limit: null,
              conversations_used: 2,
              conversations_limit: 30,
              conversation_replies: 1,
              conversation_limit: 10,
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
      messages_limit: null,
      conversations_used: 2,
      conversations_limit: 30,
      conversation_replies: 1,
      conversation_limit: 10,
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
          conversation_limit: 10,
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

  it('resolves Starter limits (no separate monthly reply cap) and per-conversation cap', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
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
          ai_conversations_mo: 30,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [
        { id: 'acc-1', ai_max_per_conversation_override: null },
        { id: 'acc-2', ai_max_per_conversation_override: 25 },
      ],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 42 },
        { account_id: 'acc-2', period, metric: 'ai_messages', used: 1 },
      ],
      ai_conversation_usage: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period,
          replies: 7,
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
      plan_id: 'starter',
      plan_name: 'Starter',
      fair_use: false,
      renewal_period: period,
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
        per_conversation: {
          conversation_id: 'conv-1',
          replies: 7,
          limit: 10,
          remaining: 3,
        },
      },
      remaining: { ai_messages: null, ai_conversations: 29 },
      status: {
        messages_exhausted: false,
        conversations_exhausted: false,
        exhausted: false,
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
          ai_conversations_mo: 100,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: null }],
      usage_counters: [],
      ai_conversation_usage: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-old',
          period: '2026-11-01',
          replies: 10,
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
      limit: 10,
      remaining: 10,
    })
    expect(snap.limits.ai_messages_mo).toBeNull()
    expect(snap.remaining.ai_messages).toBeNull()
  })

  it('marks Business as fair-use with unlimited conversations and default 10 per conversation', async () => {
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
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: null }],
      usage_counters: [
        { account_id: 'acc-1', period, metric: 'ai_messages', used: 50 },
      ],
      ai_conversation_usage: [],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.fair_use).toBe(true)
    expect(snap.can_override_max_per_conversation).toBe(true)
    expect(snap.plan_max_per_conversation).toBe(10)
    expect(snap.max_per_conversation_override).toBeNull()
    expect(snap.limits.ai_conversations_mo).toBeNull()
    expect(snap.limits.ai_max_per_conversation).toBe(10)
    expect(snap.remaining.ai_conversations).toBeNull()
    expect(snap.remaining.ai_messages).toBe(9950)
  })

  it('applies the Business per-account override to effective limits and per-conversation cap', async () => {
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
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: 25 }],
      usage_counters: [],
      ai_conversation_usage: [
        {
          account_id: 'acc-1',
          conversation_id: 'conv-1',
          period,
          replies: 5,
        },
      ],
      conversations: [{ id: 'conv-1', account_id: 'acc-1' }],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', {
      now,
      conversationId: 'conv-1',
    })
    expect(snap.plan_max_per_conversation).toBe(10)
    expect(snap.max_per_conversation_override).toBe(25)
    expect(snap.can_override_max_per_conversation).toBe(true)
    expect(snap.limits.ai_max_per_conversation).toBe(25)
    expect(snap.usage.per_conversation).toEqual({
      conversation_id: 'conv-1',
      replies: 5,
      limit: 25,
      remaining: 20,
    })
  })

  it('ignores a stale override for Starter/Pro (defense in depth)', async () => {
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
          ai_conversations_mo: 100,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: 25 }],
      usage_counters: [],
      ai_conversation_usage: [],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.can_override_max_per_conversation).toBe(false)
    expect(snap.plan_max_per_conversation).toBe(10)
    expect(snap.max_per_conversation_override).toBe(25)
    expect(snap.limits.ai_max_per_conversation).toBe(10)
  })

  it('flags conversations_exhausted when Starter reaches its 30 monthly conversations', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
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
          ai_conversations_mo: 30,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [],
      usage_counters: [],
      ai_conversation_usage: Array.from({ length: 30 }, (_, i) => ({
        account_id: 'acc-1',
        conversation_id: `conv-${i}`,
        period,
        replies: 1,
      })),
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.status).toEqual({
      messages_exhausted: false,
      conversations_exhausted: true,
      exhausted: true,
    })
    expect(snap.remaining.ai_conversations).toBe(0)
  })

  it('sums paid unexpired AI add-on packs from any purchase period into remaining and clears conversations_exhausted', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
      subscriptions: [
        { id: 'sub-1', account_id: 'acc-1', plan_id: 'starter', status: 'active' },
      ],
      plans: [
        {
          id: 'starter',
          name: 'Starter',
          ai_conversations_mo: 30,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: null }],
      usage_counters: [],
      ai_conversation_usage: Array.from({ length: 30 }, (_, i) => ({
        account_id: 'acc-1',
        conversation_id: `conv-${i}`,
        period,
        replies: 1,
      })),
      ai_addon_purchases: [
        {
          id: 'pur-1',
          account_id: 'acc-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 7,
          status: 'paid',
          period: '2026-11-01',
          expires_at: '2027-01-01T00:00:00Z',
          paid_at: '2026-12-02T00:00:00Z',
        },
        {
          id: 'pur-expired',
          account_id: 'acc-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 5,
          status: 'paid',
          period,
          expires_at: '2026-12-01T00:00:00Z',
          paid_at: '2026-11-02T00:00:00Z',
        },
        {
          id: 'pur-other',
          account_id: 'acc-2',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 9,
          status: 'paid',
          period,
          expires_at: '2027-01-01T00:00:00Z',
          paid_at: '2026-12-02T00:00:00Z',
        },
      ],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.remaining.ai_conversations).toBe(7)
    expect(snap.addons).toEqual({
      ai_conversations_remaining: 7,
      active_packs: [
        {
          purchase_id: 'pur-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 7,
          expires_at: '2027-01-01T00:00:00Z',
        },
      ],
    })
    expect(snap.status.conversations_exhausted).toBe(false)
    expect(snap.status.exhausted).toBe(false)
  })

  it('keeps conversations_exhausted true when the plan is full and packs have no remaining units', async () => {
    const period = currentPeriodKey(now)
    const db = createFakeDb({
      subscriptions: [
        { id: 'sub-1', account_id: 'acc-1', plan_id: 'starter', status: 'active' },
      ],
      plans: [
        {
          id: 'starter',
          name: 'Starter',
          ai_conversations_mo: 30,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [],
      usage_counters: [],
      ai_conversation_usage: Array.from({ length: 30 }, (_, i) => ({
        account_id: 'acc-1',
        conversation_id: `conv-${i}`,
        period,
        replies: 1,
      })),
      ai_addon_purchases: [
        {
          id: 'pur-empty',
          account_id: 'acc-1',
          pack_id: 'ai_conv_10',
          quantity: 10,
          remaining: 0,
          status: 'paid',
          period,
          expires_at: '2027-01-01T00:00:00Z',
          paid_at: '2026-12-02T00:00:00Z',
        },
      ],
    })
    const snap = await getAiQuotaSnapshot(db as never, 'acc-1', { now })
    expect(snap.addons.active_packs).toEqual([])
    expect(snap.remaining.ai_conversations).toBe(0)
    expect(snap.status.conversations_exhausted).toBe(true)
    expect(snap.status.exhausted).toBe(true)
  })
})

describe('getAiPlanQuota', () => {
  it('resolves plan limits and override scoped by accountId (cross-tenant isolation)', async () => {
    const db = createFakeDb({
      subscriptions: [
        {
          id: 'sub-1',
          account_id: 'acc-1',
          plan_id: 'business',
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
          id: 'business',
          name: 'Business',
          ai_conversations_mo: null,
          ai_messages_mo: 10000,
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [
        { id: 'acc-1', ai_max_per_conversation_override: 40 },
        { id: 'acc-2', ai_max_per_conversation_override: 20 },
      ],
    })
    const a = await getAiPlanQuota(db as never, 'acc-1')
    const b = await getAiPlanQuota(db as never, 'acc-2')
    expect(a).toMatchObject({
      plan_id: 'business',
      plan_name: 'Business',
      plan_max: 10,
      override: 40,
      effective_max: 40,
      ai_conversations_mo: null,
      ai_messages_mo: 10000,
      can_override: true,
    })
    expect(b).toMatchObject({ override: 20, effective_max: 20 })
  })

  it('reads allow_byok per account fail-closed (Business true, Starter false)', async () => {
    const db = createFakeDb({
      subscriptions: [
        { id: 'sub-1', account_id: 'acc-1', plan_id: 'business', status: 'active' },
        { id: 'sub-2', account_id: 'acc-2', plan_id: 'starter', status: 'active' },
      ],
      plans: [
        {
          id: 'business',
          name: 'Business',
          ai_conversations_mo: null,
          ai_messages_mo: 10000,
          ai_max_per_conversation: 10,
          allow_byok: true,
        },
        {
          id: 'starter',
          name: 'Starter',
          ai_conversations_mo: 30,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
          allow_byok: false,
        },
      ],
      accounts: [],
    })
    const business = await getAiPlanQuota(db as never, 'acc-1')
    const starter = await getAiPlanQuota(db as never, 'acc-2')
    expect(business.allow_byok).toBe(true)
    expect(starter.allow_byok).toBe(false)
  })

  it('returns nulls with no subscription and tolerates an out-of-range stored override', async () => {
    const noPlanDb = createFakeDb({ subscriptions: [], plans: [], accounts: [] })
    await expect(getAiPlanQuota(noPlanDb as never, 'acc-1')).resolves.toEqual({
      plan_id: null,
      plan_name: null,
      plan_max: null,
      override: null,
      effective_max: null,
      ai_conversations_mo: null,
      ai_messages_mo: null,
      can_override: false,
      allow_byok: false,
    })

    const badOverrideDb = createFakeDb({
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
          ai_max_per_conversation: 10,
        },
      ],
      accounts: [{ id: 'acc-1', ai_max_per_conversation_override: 99 }],
    })
    const q = await getAiPlanQuota(badOverrideDb as never, 'acc-1')
    expect(q.override).toBeNull()
    expect(q.effective_max).toBe(10)
  })
})
