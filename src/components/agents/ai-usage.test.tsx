import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import enMessages from '../../../messages/en.json'
import { AiQuotaPanel, type AiQuotaInfo } from './ai-usage'

function renderQuota(quota: AiQuotaInfo | null): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <AiQuotaPanel quota={quota} />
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
})
