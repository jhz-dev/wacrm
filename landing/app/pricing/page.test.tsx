/**
 * /pricing — página pública con cards, tabla comparativa y FAQ.
 * Mockea pricing-server para devolver el catálogo espejo (sin env de
 * Supabase) y verifica ISR revalidate=300 + metadata.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';

vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

vi.mock('@/lib/marketing/pricing-server', () => ({
  loadPublicPricingTiers: async () => {
    const { catalogTiers } = await import('@/lib/marketing/pricing');
    return catalogTiers();
  },
}));

import PricingPage, { generateMetadata, revalidate } from './page';

const marketing = enMessages.Marketing;
const pricing = marketing.pricing;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('/pricing (pública)', () => {
  it('mantiene ISR revalidate=300', () => {
    expect(revalidate).toBe(300);
  });

  it('genera metadata con título, descripción y canonical', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');
    const meta = await generateMetadata();
    expect((meta.title as { absolute: string }).absolute).toBe(
      marketing.meta.pricingTitle
    );
    expect(meta.description).toBe(marketing.meta.pricingDescription);
    expect(meta.alternates?.canonical).toBe('https://chatteo.co/pricing');
  });

  it('renderiza cards, comparativa y FAQ', async () => {
    const html = renderToStaticMarkup(await PricingPage());
    expect(html).toContain('<h1');
    expect(html).toContain(pricing.title);
    expect(html).toContain('Free');
    expect(html).toContain('Starter');
    expect(html).toContain('Pro');
    expect(html).toContain('Business');
    expect(html).toContain('5 AI conversations per month');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain(pricing.comparisonTitle);
    expect(html).toContain('<table');
    expect(html).toContain(pricing.faq.title);
    for (const key of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'] as const) {
      expect(html).toContain(pricing.faq[key]);
    }
    for (const key of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'] as const) {
      expect(html).toContain(pricing.faq[key]);
    }
    expect(html).toContain('$990.000');
    expect(html).toContain('$1.650.000');
    expect(html).toContain('$2.739.000');
    expect(html).toContain('$759.000');
    expect(html).not.toMatch(/agents? included/i);
  });

  it('muestra la nota fair-use y no publica el cap interno de mensajes IA', async () => {
    const html = renderToStaticMarkup(await PricingPage());
    expect(html).toContain(pricing.fairUseNote);
    expect(html).not.toContain('10,000');
  });
});
