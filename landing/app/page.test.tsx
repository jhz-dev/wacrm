/**
 * Home `/` — verifica que la sección de precios se cargue con los
 * tiers públicos y se inserte entre HowItWorks y el CTA final, con
 * ISR revalidate=300.
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async () => (key: string) => key,
}));

vi.mock('@/lib/marketing/pricing-server', () => ({
  loadPublicPricingTiers: async () => {
    const { catalogTiers } = await import('@/lib/marketing/pricing');
    return catalogTiers();
  },
}));

vi.mock('@/components/marketing/landing-hero', async () => {
  const { createElement } = await import('react');
  return {
    LandingHero: () => createElement('div', { 'data-section': 'hero' }),
  };
});

vi.mock('@/components/marketing/landing-value-props', async () => {
  const { createElement } = await import('react');
  return {
    LandingValueProps: () =>
      createElement('div', { 'data-section': 'value-props' }),
  };
});

vi.mock('@/components/marketing/landing-how-it-works', async () => {
  const { createElement } = await import('react');
  return {
    LandingHowItWorks: () =>
      createElement('div', { 'data-section': 'how-it-works' }),
  };
});

vi.mock('@/components/marketing/landing-pricing', async () => {
  const { createElement } = await import('react');
  return {
    LandingPricing: ({ tiers }: { tiers: { id: string }[] }) =>
      createElement('div', {
        'data-section': 'pricing',
        'data-tiers': tiers.map((tier) => tier.id).join(','),
      }),
  };
});

vi.mock('@/components/marketing/landing-cta', async () => {
  const { createElement } = await import('react');
  return {
    LandingCta: () => createElement('div', { 'data-section': 'cta' }),
  };
});

import LandingPage, { revalidate } from './page';

describe('home pública (/)', () => {
  it('mantiene ISR revalidate=300', () => {
    expect(revalidate).toBe(300);
  });

  it('inserta la sección de precios entre HowItWorks y CTA con los tiers cargados', async () => {
    const html = renderToStaticMarkup(await LandingPage());
    const sections = [
      'data-section="hero"',
      'data-section="value-props"',
      'data-section="how-it-works"',
      'data-section="pricing"',
      'data-section="cta"',
    ];
    const positions = sections.map((marker) => html.indexOf(marker));
    expect(positions.every((pos) => pos >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).toContain('data-tiers="free,starter,pro,business"');
  });
});
