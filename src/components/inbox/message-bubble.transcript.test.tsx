import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import messages from '../../../messages/en.json'
import type { Message } from '@/types'

import { MessageBubble } from './message-bubble'

/**
 * Voice-note transcripts (written to `messages.content_text` by the
 * auto-reply's STT step) must be visible in the inbox, under the audio
 * player — before this, the audio case dropped content_text entirely and
 * agents saw a silent bubble they had to play by ear.
 *
 * Rendered through the real MessageBubble + en.json catalogue, so the
 * i18n label is part of the contract: a missing `Inbox.bubble.
 * voiceTranscript` key fails here AND in the locale-parity suite.
 */

function voiceMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    content_type: 'audio',
    media_url: 'https://cdn.test/storage/chat-media/acct/inbound/v.ogg',
    media_type: 'audio/ogg',
    status: 'delivered',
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

describe('MessageBubble — voice-note transcript', () => {
  it('shows the transcript under the player when content_text exists', () => {
    const html = renderBubble(
      voiceMessage({ content_text: 'hola, quiero precios' }),
    )
    // The player still renders...
    expect(html).toContain('<audio')
    // ...and the transcript is visible beside its catalogue label.
    expect(html).toContain('Transcript')
    expect(html).toContain('hola, quiero precios')
  })

  it('collapses a long transcript behind a native details/summary', () => {
    const long =
      'Necesito que me ayuden con la factura del mes pasado porque llegó con un cobro duplicado y mi contadora necesita el soporte para cerrar el trimestre. '
    const html = renderBubble(voiceMessage({ content_text: long }))
    expect(html).toContain('<details')
    expect(html).toContain('<summary')
    expect(html).toContain(long.trim())
  })

  it('renders a short transcript without the collapsible wrapper', () => {
    const html = renderBubble(voiceMessage({ content_text: 'hola' }))
    expect(html).not.toContain('<details')
    expect(html).toContain('hola')
  })

  it('renders only the player when the voice note has no transcript', () => {
    const html = renderBubble(voiceMessage({ content_text: undefined }))
    expect(html).toContain('<audio')
    expect(html).not.toContain('Transcript')
  })

  it('renders only the player when content_text is blank', () => {
    const html = renderBubble(voiceMessage({ content_text: '   ' }))
    expect(html).toContain('<audio')
    expect(html).not.toContain('Transcript')
  })
})
