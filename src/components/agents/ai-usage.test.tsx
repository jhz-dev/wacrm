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
    limits: {
      ai_messages_mo: 500,
      ai_conversations_mo: 5,
      ai_max_per_conversation: 100,
    },
    usage: {
      ai_messages: 42,
      ai_conversations: 3,
      per_conversation: null,
    },
    remaining: { ai_messages: 458, ai_conversations: 2 },
    status: {
      messages_exhausted: false,
      conversations_exhausted: false,
      exhausted: false,
    },
    ...overrides,
  }
}

describe('AiQuotaPanel', () => {
  it('renders Starter usage vs limits including per-conversation cap', () => {
    const html = renderQuota(quota())
    expect(html).toContain('Plan usage')
    expect(html).toContain('Bot replies')
    expect(html).toContain('42 / 500')
    expect(html).toContain('Conversations with AI')
    expect(html).toContain('3 / 5')
    expect(html).toContain('Up to 100 replies per conversation')
    expect(html).not.toContain('Quota reached')
  })

  it('renders Business fair-use without advertising the internal 10k message cap', () => {
    const html = renderQuota(
      quota({
        plan_id: 'business',
        plan_name: 'Business',
        fair_use: true,
        limits: {
          ai_messages_mo: 10000,
          ai_conversations_mo: null,
          ai_max_per_conversation: 200,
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
    expect(html).toContain('Up to 200 replies per conversation')
    expect(html).not.toContain('10000')
    expect(html).not.toContain('10,000')
    expect(html).not.toContain('/ 10000')
  })

  it('shows the exhausted badge when the monthly quota is reached', () => {
    const html = renderQuota(
      quota({
        usage: {
          ai_messages: 500,
          ai_conversations: 5,
          per_conversation: null,
        },
        remaining: { ai_messages: 0, ai_conversations: 0 },
        status: {
          messages_exhausted: true,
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
