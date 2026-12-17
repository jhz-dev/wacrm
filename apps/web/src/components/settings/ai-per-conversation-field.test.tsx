import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import enMessages from '../../../messages/en.json'
import {
  AiPerConversationField,
  type AiPerConversationFieldProps,
} from './ai-per-conversation-field'

function render(props: Partial<AiPerConversationFieldProps> = {}): string {
  const base: AiPerConversationFieldProps = {
    enforcementEnabled: true,
    isBusiness: false,
    planName: 'Starter',
    effectiveLimit: 10,
    planMax: 10,
    businessValue: 10,
    onBusinessChange: vi.fn(),
    legacyValue: 3,
    onLegacyChange: vi.fn(),
    disabled: false,
    autoReplyEnabled: true,
    ...props,
  }
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <AiPerConversationField {...base} />
    </NextIntlClientProvider>,
  )
}

describe('AiPerConversationField (Configuración — Opción A)', () => {
  it('enforcement ON + Starter/Pro: texto read-only con plan, límite y renovación, sin input', () => {
    const html = render({
      enforcementEnabled: true,
      isBusiness: false,
      planName: 'Pro',
      effectiveLimit: 10,
    })
    expect(html).toContain(
      'Your Pro plan allows up to 10 replies per conversation; renews on the 1st of each month.',
    )
    expect(html).not.toContain('<input')
    expect(html).not.toContain('type="number"')
  })

  it('enforcement ON + Business: input editable 1..50 con el valor del override', () => {
    const html = render({
      enforcementEnabled: true,
      isBusiness: true,
      planName: 'Business',
      effectiveLimit: 25,
      businessValue: 25,
    })
    expect(html).toContain('<input')
    expect(html).toContain('type="number"')
    expect(html).toContain('min="1"')
    expect(html).toContain('max="50"')
    expect(html).toContain('value="25"')
    expect(html).toContain('Between 1 and 50; default is 10.')
    expect(html).not.toContain('Unlimited')
  })

  it('enforcement OFF: mantiene el input legacy 1..20 con comportamiento actual', () => {
    const html = render({
      enforcementEnabled: false,
      isBusiness: false,
      legacyValue: 4,
    })
    expect(html).toContain('<input')
    expect(html).toContain('min="1"')
    expect(html).toContain('max="20"')
    expect(html).toContain('value="4"')
    expect(html).toContain('Max auto-replies per conversation')
    expect(html).not.toContain('Between 1 and 50')
  })

  it('sin permiso de edición o auto-reply apagado: Business input deshabilitado', () => {
    const disabled = render({
      enforcementEnabled: true,
      isBusiness: true,
      businessValue: 10,
      disabled: true,
    })
    expect(disabled).toMatch(/<input[^>]*disabled/)

    const autoOff = render({
      enforcementEnabled: true,
      isBusiness: true,
      businessValue: 10,
      autoReplyEnabled: false,
    })
    expect(autoOff).toMatch(/<input[^>]*disabled/)
  })
})
