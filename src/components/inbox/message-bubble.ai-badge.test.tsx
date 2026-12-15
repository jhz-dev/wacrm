import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import messages from '../../../messages/en.json'
import type { Message } from '@/types'

import { MessageBubble } from './message-bubble'

/**
 * The inbox AI badge must appear on outbound replies the auto-reply bot
 * generated and nowhere else. It is a prominent inverted pill with a
 * sparkle icon, an accessible title/aria-label, and CSS-only motion that
 * honours prefers-reduced-motion (see globals.css).
 */

function textMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'bot',
    content_type: 'text',
    content_text: 'Hola, ¿en qué puedo ayudarte?',
    status: 'sent',
    created_at: '2026-12-10T12:00:00.000Z',
    ...overrides,
  }
}

function renderBubble(message: Message): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <MessageBubble message={message} />
    </NextIntlClientProvider>,
  )
}

describe('MessageBubble — AI badge', () => {
  it('shows an accessible pill with title, label and sparkle icon for AI replies', () => {
    const html = renderBubble(textMessage({ ai_generated: true }))
    expect(html).toContain('ai-badge')
    expect(html).toContain('ai-badge-sparkle')
    expect(html).toContain('title="Sent automatically by the AI assistant"')
    expect(html).toContain('aria-label="Sent automatically by the AI assistant"')
    expect(html).toContain('>AI<')
    expect(html).toMatch(
      /<svg(?=[^>]*ai-badge-sparkle)(?=[^>]*aria-hidden="true")[^>]*>/,
    )
  })

  it('does not show the badge when ai_generated is false or missing', () => {
    expect(renderBubble(textMessage({ ai_generated: false }))).not.toContain('ai-badge')
    expect(renderBubble(textMessage())).not.toContain('ai-badge')
  })

  it('does not show the badge for human agents or deterministic flow/bot sends', () => {
    const human = textMessage({ sender_type: 'agent', ai_generated: false })
    const flow = textMessage({ sender_type: 'bot', ai_generated: false })
    expect(renderBubble(human)).not.toContain('ai-badge')
    expect(renderBubble(flow)).not.toContain('ai-badge')
  })

  it('does not show the badge on customer bubbles even if the flag is set', () => {
    const html = renderBubble(
      textMessage({ sender_type: 'customer', ai_generated: true }),
    )
    expect(html).not.toContain('ai-badge')
    expect(html).not.toContain('Sent automatically by the AI assistant')
  })
})
