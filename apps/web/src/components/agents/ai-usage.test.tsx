import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import enMessages from '../../../messages/en.json'
import {
  AiQuotaPanel,
  UsageCostSummary,
  type AiQuotaInfo,
  type UsageTotals,
} from './ai-usage'

function renderQuota(
  quota: AiQuotaInfo | null,
  canBuyPacks = false,
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <AiQuotaPanel quota={quota} canBuyPacks={canBuyPacks} />
    </NextIntlClientProvider>,
  )
}

function quota(overrides: Partial<AiQuotaInfo> = {}): AiQuotaInfo {
  return {
    period: '2026-12-01',
    plan_id: 'starter',
    plan_name: 'Starter',
    enforcement_enabled: true,
    fair_use: false,
    renewal_period: '2026-12-01',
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
      ai_conversations: 3,
      per_conversation: null,
    },
    remaining: { ai_messages: null, ai_conversations: 27 },
    status: {
      messages_exhausted: false,
      conversations_exhausted: false,
      exhausted: false,
    },
    ...overrides,
  }
}

describe('AiQuotaPanel', () => {
  it('renders Starter usage without a false Unlimited label (30 conversations, 10 per conversation)', () => {
    const html = renderQuota(quota())
    expect(html).toContain('Plan usage')
    expect(html).toContain('Bot replies')
    expect(html).toContain('42 replies this month')
    expect(html).toContain('Up to 10 replies per conversation')
    expect(html).toContain('Conversations with AI')
    expect(html).toContain('3 / 30')
    expect(html).toContain('Renews on the 1st of each month.')
    expect(html).not.toContain('Unlimited')
    expect(html).not.toContain('Ilimitado')
    expect(html).not.toContain('/ 500')
    expect(html).not.toContain('Quota reached')
  })

  it('renders Pro with 100 conversations and 10 per conversation', () => {
    const html = renderQuota(
      quota({
        plan_id: 'pro',
        plan_name: 'Pro',
        limits: {
          ai_messages_mo: null,
          ai_conversations_mo: 100,
          ai_max_per_conversation: 10,
        },
        usage: {
          ai_messages: 120,
          ai_conversations: 12,
          per_conversation: null,
        },
        remaining: { ai_messages: null, ai_conversations: 88 },
      }),
    )
    expect(html).toContain('120 replies this month')
    expect(html).toContain('12 / 100')
    expect(html).toContain('Up to 10 replies per conversation')
    expect(html).not.toContain('Unlimited')
  })

  it('renders Business fair-use without advertising the internal 10k message cap', () => {
    const html = renderQuota(
      quota({
        plan_id: 'business',
        plan_name: 'Business',
        fair_use: true,
        plan_max_per_conversation: 10,
        max_per_conversation_override: 25,
        can_override_max_per_conversation: true,
        limits: {
          ai_messages_mo: 10000,
          ai_conversations_mo: null,
          ai_max_per_conversation: 25,
        },
        usage: {
          ai_messages: 120,
          ai_conversations: 40,
          per_conversation: null,
        },
        remaining: { ai_messages: 9880, ai_conversations: null },
      }),
    )
    expect(html).toContain('Unlimited fair use')
    expect(html).toContain('Unlimited')
    expect(html).toContain('120 used')
    expect(html).toContain('Up to 25 replies per conversation')
    expect(html).toContain('Renews on the 1st of each month.')
    expect(html).not.toContain('10000')
    expect(html).not.toContain('10,000')
    expect(html).not.toContain('/ 10000')
  })

  it('renders Business default 10 per conversation when there is no override', () => {
    const html = renderQuota(
      quota({
        plan_id: 'business',
        plan_name: 'Business',
        fair_use: true,
        limits: {
          ai_messages_mo: 10000,
          ai_conversations_mo: null,
          ai_max_per_conversation: 10,
        },
        usage: {
          ai_messages: 5,
          ai_conversations: 2,
          per_conversation: null,
        },
        remaining: { ai_messages: 9995, ai_conversations: null },
      }),
    )
    expect(html).toContain('Up to 10 replies per conversation')
    expect(html).not.toContain('10000')
  })

  it('shows the exhausted badge when the monthly quota is reached', () => {
    const html = renderQuota(
      quota({
        usage: {
          ai_messages: 42,
          ai_conversations: 30,
          per_conversation: null,
        },
        remaining: { ai_messages: null, ai_conversations: 0 },
        status: {
          messages_exhausted: false,
          conversations_exhausted: true,
          exhausted: true,
        },
      }),
    )
    expect(html).toContain('Quota reached')
  })

  it('renders nothing without quota data', () => {
    expect(renderQuota(null)).toBe('')
  })

  it('shows AI add-on packs remaining/expiry and combined plan+pack meter', () => {
    const html = renderQuota(
      quota({
        usage: {
          ai_messages: 42,
          ai_conversations: 32,
          per_conversation: null,
        },
        remaining: { ai_messages: null, ai_conversations: 8 },
        addons: {
          ai_conversations_remaining: 8,
          active_packs: [
            {
              purchase_id: 'pur-1',
              pack_id: 'ai_conv_10',
              quantity: 10,
              remaining: 8,
              expires_at: '2027-01-01T12:00:00.000Z',
            },
          ],
        },
        status: {
          messages_exhausted: false,
          conversations_exhausted: false,
          exhausted: false,
        },
      }),
      true,
    )
    // Combined bar: used 32 + remaining 8 = 40.
    expect(html).toContain('32 / 40')
    expect(html).toContain('AI packs: 8 conversations remaining')
    expect(html).toContain('8 of 10 remaining')
    expect(html).toContain('Expire on 1 Jan 2027')
    expect(html).not.toContain(enMessages.Agents.usage.buyPackCta)
  })

  it('shows the buy-pack CTA when conversations are exhausted for an admin non-fair-use plan', () => {
    const html = renderQuota(
      quota({
        usage: {
          ai_messages: 42,
          ai_conversations: 30,
          per_conversation: null,
        },
        remaining: { ai_messages: null, ai_conversations: 0 },
        status: {
          messages_exhausted: false,
          conversations_exhausted: true,
          exhausted: true,
        },
      }),
      true,
    )
    expect(html).toContain('Add a pack to keep replying this month.')
    expect(html).toContain(enMessages.Agents.usage.buyPackCta)
    expect(html).toContain('/settings/billing#addons')
  })

  it('does not show the pack CTA for non-admin or Business fair-use', () => {
    const exhausted = quota({
      usage: {
        ai_messages: 42,
        ai_conversations: 30,
        per_conversation: null,
      },
      remaining: { ai_messages: null, ai_conversations: 0 },
      status: {
        messages_exhausted: false,
        conversations_exhausted: true,
        exhausted: true,
      },
    })
    expect(renderQuota(exhausted, false)).not.toContain(
      enMessages.Agents.usage.buyPackCta,
    )
    const business = renderQuota(
      quota({
        plan_id: 'business',
        plan_name: 'Business',
        fair_use: true,
        limits: {
          ai_messages_mo: 10000,
          ai_conversations_mo: null,
          ai_max_per_conversation: 10,
        },
        status: {
          messages_exhausted: false,
          conversations_exhausted: true,
          exhausted: true,
        },
      }),
      true,
    )
    expect(business).not.toContain(enMessages.Agents.usage.buyPackCta)
  })
})

function renderCost(totals: UsageTotals): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <UsageCostSummary totals={totals} />
    </NextIntlClientProvider>,
  )
}

describe('UsageCostSummary', () => {
  const base: UsageTotals = {
    calls: 2,
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    cost_usd: 0.00045,
    cost_cop: 1.58,
    fallback_calls: 0,
  }

  it('renders estimated COP + USD cost and the non-invoice hint', () => {
    const html = renderCost(base)
    expect(html).toContain(enMessages.Agents.usage.estimatedCost)
    expect(html).toContain(enMessages.Agents.usage.estimatedCostHint)
    expect(html).toContain('COP')
    expect(html).toContain('$0.00045')
  })

  it('renders fallback call count when fallbacks happened', () => {
    const html = renderCost({ ...base, fallback_calls: 3 })
    expect(html).toContain('3 fallback calls')
    expect(renderCost({ ...base, fallback_calls: 1 })).toContain('1 fallback call')
  })

  it('renders nothing for legacy totals without cost or fallbacks', () => {
    expect(
      renderCost({ ...base, cost_usd: 0, cost_cop: 0, fallback_calls: 0 }),
    ).toBe('')
  })
})
