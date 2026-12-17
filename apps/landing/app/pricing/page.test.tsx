/**
 * /pricing — página pública con flow strip, cards, tabla comparativa,
 * FAQ (q2 y q6 abiertas por defecto, q7 IVA) y links legales/contacto.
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
const legal = enMessages.Legal;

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

  it('renderiza flow strip, cards, comparativa y FAQ', async () => {
    const html = renderToStaticMarkup(await PricingPage());
    expect(html).toContain('<h1');
    expect(html).toContain(pricing.title);
    expect(html).toContain(pricing.subtitle);
    expect(html).toContain(pricing.flow.title);
    for (const key of ['step1', 'step2', 'step3', 'step4'] as const) {
      expect(html).toContain(pricing.flow[key]);
    }
    expect(html).toContain('Free');
    expect(html).toContain('Starter');
    expect(html).toContain('Pro');
    expect(html).toContain('Business');
    expect(html).toContain('5 AI conversations per month');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain(pricing.reassurance);
    expect(html).toContain(pricing.taxNote);
    expect(html).toContain(pricing.comparisonTitle);
    expect(html).toContain('<table');
    expect(html).toContain(pricing.faq.title);
    for (const key of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8'] as const) {
      expect(html).toContain(pricing.faq[key]);
    }
    for (const key of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'] as const) {
      expect(html).toContain(pricing.faq[key]);
    }
    expect(pricing.flow.step3).toMatch(/Bre-B/);
    expect(pricing.flow.step4).not.toMatch(/wompi/i);
    expect(pricing.faq.a8).toMatch(/Bre-B/);
    expect(html).toContain('$990.000');
    expect(html).toContain('$1.650.000');
    expect(html).toContain('$2.739.000');
    expect(html).toContain('$759.000');
    expect(html).not.toMatch(/agents? included/i);
  });

  it('abre q2 y q6 por defecto, numera los anchors faq-qN y enlaza términos/contacto', async () => {
    const html = renderToStaticMarkup(await PricingPage());
    for (let i = 1; i <= 8; i++) {
      expect(html).toContain(`id="faq-q${i}"`);
    }
    expect(html).toMatch(/<details[^>]*id="faq-q2"[^>]*open/);
    expect(html).toMatch(/<details[^>]*id="faq-q6"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q1"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q3"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q4"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q5"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q7"[^>]*open/);
    expect(html).not.toMatch(/<details[^>]*id="faq-q8"[^>]*open/);
    expect(html).toContain(pricing.faq.q7);
    expect(html).toContain(pricing.faq.a7);
    expect(html).toContain(pricing.faq.a2);
    expect(html).toContain(pricing.faq.a6);
    expect(html).toContain('href="#faq-q3"');
    expect(html).toContain('href="/terminos"');
    expect(html).toContain(legal.common.terms);
    expect(html).toContain(`mailto:${pricing.faq.contactEmail}`);
    expect(html).toContain(pricing.faq.contactEmail);
  });

  it('muestra la nota fair-use y no publica el cap interno de mensajes IA', async () => {
    const html = renderToStaticMarkup(await PricingPage());
    expect(html).toContain(pricing.fairUseNote);
    expect(html).not.toContain('10,000');
  });
});
