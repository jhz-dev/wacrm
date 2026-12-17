/**
 * LandingPricing — sección de precios de la home: reutiliza
 * PricingTiers, muestra los 3 planes y enlaza a /pricing con
 * "Ver todos los detalles".
 */
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';
import { catalogTiers } from '@/lib/marketing/pricing';

vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import { LandingPricing } from './landing-pricing';

const pricing = enMessages.Marketing.pricing;

async function renderHomePricing(): Promise<string> {
  return renderToStaticMarkup(
    await LandingPricing({ tiers: catalogTiers() })
  );
}

describe('LandingPricing (sección de precios de la home)', () => {
  it('muestra título, subtítulo y los 3 planes reutilizando las cards', async () => {
    const html = await renderHomePricing();
    expect(html).toContain(pricing.title);
    expect(html).toContain(pricing.subtitle);
    expect(html).toContain('Free');
    expect(html).toContain('Starter');
    expect(html).toContain('Pro');
    expect(html).toContain('Business');
    expect(html).toContain('5 AI conversations per month');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain(pricing.fairUseNote);
  });

  it('enlaza a /pricing con "Ver todos los detalles" y ancla la ayuda al FAQ de /pricing', async () => {
    const html = await renderHomePricing();
    expect(html).toContain('href="/pricing"');
    expect(html).toContain(pricing.seeAllDetails);
    expect(html).toContain('href="/pricing#faq-q3"');
    expect(html).toContain(pricing.taxNote);
    expect(html).toContain(pricing.reassurance);
  });

  it('anuncia la opción anual y el ahorro en el subtítulo', async () => {
    const html = await renderHomePricing();
    expect(html).toContain(pricing.subtitle);
    expect(pricing.subtitle.toLowerCase()).toContain('annual');
    expect(html).toContain(pricing.yearlyEquivalent.replace('{monthly}', '$82.500').replace('{savings}', '$90.000'));
  });

  it('respeta la jerarquía h2 de sección y h3 por card', async () => {
    const html = await renderHomePricing();
    expect(html).toMatch(new RegExp(`<h2[^>]*>${pricing.title}</h2>`));
    expect(html).toMatch(/<h3[^>]*>Free<\/h3>/);
    expect(html).toMatch(/<h3[^>]*>Starter<\/h3>/);
    expect(html).toMatch(/<h3[^>]*>Pro<\/h3>/);
    expect(html).toMatch(/<h3[^>]*>Business<\/h3>/);
  });
});
