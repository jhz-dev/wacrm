/**
 * PricingTiers — cards de planes reutilizadas en home y /pricing.
 * Verifica: usuarios del equipo (no "agentes"), conversaciones de
 * WhatsApp/mes vs conversaciones con IA/mes, respuestas por
 * conversación (Business configurable), nota fair-use y CTA signup.
 */
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';
import { appUrl } from '@/lib/app-url';
import { catalogTiers, type PricingTier } from '@/lib/marketing/pricing';

vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import { PricingTiers } from './pricing-tiers';

const pricing = enMessages.Marketing.pricing;

async function renderTiers(
  tiers: PricingTier[] = catalogTiers(),
  headingLevel?: 'h2' | 'h3'
): Promise<string> {
  const props = headingLevel ? { tiers, headingLevel } : { tiers };
  return renderToStaticMarkup(await PricingTiers(props));
}

describe('PricingTiers (cards de planes)', () => {
  it('muestra los 4 planes con precios, Free gratis para siempre y trial real por tier', async () => {
    const html = await renderTiers();
    expect(html).toContain('Free');
    expect(html).toContain('Starter');
    expect(html).toContain('Pro');
    expect(html).toContain('Business');
    expect(html).toContain(pricing.freePrice);
    expect(html).toContain(pricing.freeForever);
    expect(html).toContain('$90.000');
    expect(html).toContain('$150.000');
    expect(html).toContain('$249.000');
    expect(html).toContain('15-day free trial');
    expect(html).toContain('20-day free trial');
    expect(html).toContain(pricing.businessMonthlyNote.replace('{included}', '2').replace('{extra}', '$69.000'));
    expect(html).toContain(pricing.yearlyNote.replace('{price}', '$990.000'));
    expect(html).toContain(pricing.yearlyNote.replace('{price}', '$1.650.000'));
    expect(html).toContain(pricing.businessYearlyNote.replace('{price}', '$2.739.000').replace('{included}', '2').replace('{extra}', '$759.000'));
    expect(html).toContain('(1 month free)');
  });

  it('usa usuarios del equipo, límites correctos y Business híbrido sin "unlimited users"', async () => {
    const html = await renderTiers();
    expect(html).toContain('2 team users');
    expect(html).toContain('5 team users');
    expect(html).toContain('1 team user');
    expect(html).toContain('2 users included · additional $69.000/mo');
    expect(html).toContain('50 WhatsApp conversations per month');
    expect(html).toContain('200 WhatsApp conversations per month');
    expect(html).toContain('500 WhatsApp conversations per month');
    expect(html).toContain('Unlimited WhatsApp conversations');
    expect(html).toContain('5 AI conversations per month');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain(pricing.byokIncluded);
    expect(html).toContain(pricing.byokBusinessOnly);
    expect(html).not.toContain('Unlimited users');
    expect(html).not.toMatch(/agents? included/i);
    expect(html).not.toMatch(/unlimited agents/i);
  });

  it('muestra respuestas por conversación y Business configurable con fair-use', async () => {
    const html = await renderTiers();
    expect(html).toContain('10 replies per conversation');
    expect(html).toContain(
      'Configurable replies per conversation (10 by default)'
    );
    expect(html).toContain(pricing.fairUseNote);
    // El cap interno de mensajes IA de Business no se publica.
    expect(html).not.toContain('10,000');
  });

  it('omite la fila de respuestas si el tier no trae tope (defensivo)', async () => {
    const starter = catalogTiers()[0];
    const html = await renderTiers(
      [{ ...starter, aiMaxPerConversation: null }],
      'h3'
    );
    expect(html).not.toContain('replies per conversation');
    expect(html).not.toContain(pricing.fairUseNote);
  });

  it('respeta el nivel de heading (h3 en home, h2 por defecto)', async () => {
    const h3Html = await renderTiers(catalogTiers(), 'h3');
    expect(h3Html).toMatch(/<h3[^>]*>Starter<\/h3>/);
    expect(h3Html).not.toMatch(/<h2/);

    const h2Html = await renderTiers();
    expect(h2Html).toMatch(/<h2[^>]*>Starter<\/h2>/);
  });

  it('enlaza cada CTA al signup absoluto del app', async () => {
    const html = await renderTiers();
    expect(html).toContain(`href="${appUrl('/signup')}"`);
    expect(html.split(`href="${appUrl('/signup')}"`)).toHaveLength(5);
    expect(html).toContain(pricing.cta);
  });
});
