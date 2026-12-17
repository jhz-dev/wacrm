/**
 * LandingChatMock — illustrative hero conversation: reflects both
 * payment options (Wompi link or bank transfer/Bre-B), the receipt
 * sent over WhatsApp and human confirmation after review, keeping the
 * illustrative caption.
 */
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import { LandingChatMock } from './landing-chat-mock';

const hero = enMessages.Marketing.hero;

describe('LandingChatMock (conversación ilustrativa del hero)', () => {
  it('muestra link de pago o transferencia/Bre-B, comprobante y confirmación tras revisión', async () => {
    const html = renderToStaticMarkup(await LandingChatMock()).replace(
      /&#x27;/g,
      "'",
    );
    expect(html).toContain(`aria-label="${hero.mockLabel}"`);
    expect(html).toContain(hero.mockMsg2);
    expect(html).toContain(hero.mockPayTitle);
    expect(html).toContain(hero.mockPayAmount);
    expect(html).toContain(hero.mockMsg3);
    expect(html).toContain(hero.mockConfirmed);
    expect(hero.mockMsg2).toContain('payment link');
    expect(hero.mockMsg2).toContain('Bre-B');
    expect(hero.mockMsg3).toContain('receipt');
    expect(hero.mockConfirmed).toContain('after review');
  });

  it('conserva el caption de ejemplo ilustrativo', async () => {
    const html = renderToStaticMarkup(await LandingChatMock());
    expect(html).toContain(hero.mockCaption);
    expect(hero.mockCaption.startsWith('Illustrative example')).toBe(true);
  });
});
