/**
 * PricingTiers — cards de planes reutilizadas en home y /pricing.
 * Verifica: precios mensuales/anuales con equivalencia y ahorro
 * derivados, bloque único de asiento Business, CTA por plan con
 * deep-link, audiencia, reassurance/IVA, sin jerga y sin duplicados.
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
  headingLevel?: 'h2' | 'h3',
  faqHref?: string
): Promise<string> {
  const props = {
    tiers,
    ...(headingLevel ? { headingLevel } : {}),
    ...(faqHref ? { faqHref } : {}),
  };
  return renderToStaticMarkup(await PricingTiers(props));
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('PricingTiers (cards de planes)', () => {
  it('muestra los 4 planes con precios, Free gratis para siempre y trial real por tier', async () => {
    const html = await renderTiers();
    expect(html).toContain('Free');
    expect(html).toContain('Starter');
    expect(html).toContain('Pro');
    expect(html).toContain('Business');
    expect(html).toContain(pricing.freeForever);
    // Free no duplica el mensaje con un pill extra.
    expect(count(html, pricing.freeForever)).toBe(1);
    expect(html).toContain('$90.000');
    expect(html).toContain('$150.000');
    expect(html).toContain('$249.000');
    expect(html).toContain('15-day free trial');
    expect(html).toContain('20-day free trial');
    expect(html).toContain(
      pricing.businessSeatNote
        .replace('{included}', '2')
        .replace('{monthly}', '$69.000')
        .replace('{yearly}', '$759.000')
        .replace('{savings}', '$69.000')
    );
    expect(html).toContain(pricing.yearlyNote.replace('{price}', '$990.000'));
    expect(html).toContain(pricing.yearlyNote.replace('{price}', '$1.650.000'));
    expect(html).toContain(pricing.yearlyNote.replace('{price}', '$2.739.000'));
    expect(html).toContain('(1 month free)');
  });

  it('deriva la equivalencia mensual y el ahorro anual de cada plan pago', async () => {
    const html = await renderTiers();
    expect(html).toContain(
      pricing.yearlyEquivalent
        .replace('{monthly}', '$82.500')
        .replace('{savings}', '$90.000')
    );
    expect(html).toContain(
      pricing.yearlyEquivalent
        .replace('{monthly}', '$137.500')
        .replace('{savings}', '$150.000')
    );
    expect(html).toContain(
      pricing.yearlyEquivalent
        .replace('{monthly}', '$228.250')
        .replace('{savings}', '$249.000')
    );
    expect(html).toContain(pricing.yearlyCta);
    expect(html.split(pricing.yearlyCta)).toHaveLength(4);
  });

  it('usa usuarios del equipo, límites correctos y Business híbrido sin "unlimited users"', async () => {
    const html = await renderTiers();
    expect(html).toContain('2 team users');
    expect(html).toContain('5 team users');
    expect(html).toContain('1 team user');
    expect(html).not.toContain('2 users included · additional $69.000/mo');
    expect(html).toContain('50 WhatsApp conversations per month');
    expect(html).toContain('200 WhatsApp conversations per month');
    expect(html).toContain('500 WhatsApp conversations per month');
    expect(html).toContain('Unlimited WhatsApp conversations');
    expect(html).toContain('5 AI conversations per month');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    // BYOK ya no aparece como bullet de card; queda el footnote en lenguaje llano.
    expect(html).not.toContain(pricing.byokIncluded);
    expect(html).toContain(pricing.byokBusinessOnly);
    expect(html).not.toContain('Unlimited users');
    expect(html).not.toMatch(/agents? included/i);
    expect(html).not.toMatch(/unlimited agents/i);
  });

  it('muestra respuestas de IA por chat y Business configurable con fair-use', async () => {
    const html = await renderTiers();
    expect(html).toContain('Up to 10 AI replies per chat');
    expect(html).toContain(
      'Configurable AI replies per chat (10 by default)'
    );
    expect(html).toContain(pricing.fairUseNote);
    // El cap interno de mensajes IA de Business no se publica.
    expect(html).not.toContain('10,000');
  });

  it('omite la fila de respuestas si el tier no trae tope (defensivo)', async () => {
    const free = catalogTiers()[0];
    const html = await renderTiers(
      [{ ...free, aiMaxPerConversation: null }],
      'h3'
    );
    expect(html).not.toContain('replies per chat');
    expect(html).not.toContain(pricing.fairUseNote);
  });

  it('respeta el nivel de heading (h3 en home, h2 por defecto)', async () => {
    const h3Html = await renderTiers(catalogTiers(), 'h3');
    expect(h3Html).toMatch(/<h3[^>]*>Starter<\/h3>/);
    expect(h3Html).not.toMatch(/<h2/);

    const h2Html = await renderTiers();
    expect(h2Html).toMatch(/<h2[^>]*>Starter<\/h2>/);
  });

  it('enlaza cada CTA con intención de plan y las páginas anuales con interval=yearly', async () => {
    const html = await renderTiers();
    expect(html).toContain(`href="${appUrl('/signup?plan=free')}"`);
    expect(html).toContain(`href="${appUrl('/signup?plan=starter')}"`);
    expect(html).toContain(`href="${appUrl('/signup?plan=pro')}"`);
    expect(html).toContain(`href="${appUrl('/signup?plan=business')}"`);
    for (const id of ['starter', 'pro', 'business']) {
      expect(html).toContain(
        `href="${appUrl(`/signup?plan=${id}&interval=yearly`).replace('&', '&amp;')}"`
      );
    }
    // 4 CTAs de card (Free + 3 pagos) sin el query anual.
    expect(html.match(/href="[^"]*\/signup\?plan=[a-z]+"/g)).toHaveLength(4);
    expect(html).not.toContain(
      `${appUrl('/signup?plan=free')}&interval=yearly`
    );
  });

  it('distingue CTA Free (crear cuenta) de CTA de prueba paga, con aria-label por plan', async () => {
    const html = await renderTiers();
    expect(html).toContain(pricing.freeCta);
    expect(html).toContain(pricing.trialCta.replace('{days}', '15'));
    expect(html).toContain(pricing.trialCta.replace('{days}', '20'));
    expect(html).toContain(
      pricing.ctaAria
        .replace('{action}', pricing.freeCta)
        .replace('{plan}', 'Free')
    );
    expect(html).toContain(
      pricing.ctaAria
        .replace('{action}', pricing.trialCta.replace('{days}', '15'))
        .replace('{plan}', 'Starter')
    );
    expect(html).toContain(
      pricing.ctaAria
        .replace('{action}', pricing.trialCta.replace('{days}', '20'))
        .replace('{plan}', 'Business')
    );
  });

  it('ancla la ayuda de "conversación con IA" al FAQ y permite override para la home', async () => {
    const defaultHtml = await renderTiers();
    expect(defaultHtml).toContain(`href="${'#faq-q3'}"`);
    expect(defaultHtml).toContain(pricing.aiConversationHelp);

    const homeHtml = await renderTiers(
      catalogTiers(),
      'h3',
      '/pricing#faq-q3'
    );
    expect(homeHtml).toContain('href="/pricing#faq-q3"');
  });

  it('muestra reassurance, nota de IVA, audiencia por plan y CTA anclado abajo', async () => {
    const html = await renderTiers();
    expect(html).toContain(pricing.reassurance);
    expect(html).toContain(pricing.taxNote);
    for (const key of ['free', 'starter', 'pro', 'business'] as const) {
      expect(html).toContain(pricing.audience[key]);
    }
    expect(html.replace(/&#x27;/g, "'")).toContain(pricing.includesTitle);
    expect(html).toContain('ring-[#D97706]/60');
    expect(html).toContain('mt-auto pt-6');
    expect(html).toContain('md:min-h-[15.5rem]');
  });
});
