/**
 * PricingComparison — tabla comparativa semántica de /pricing:
 * precios incrementales + límites + módulos, scroll accesible,
 * primera columna sticky y contraste de X.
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

import { PricingComparison } from './pricing-comparison';

const pricing = enMessages.Marketing.pricing;
const modules = enMessages.Marketing.modules;

async function renderComparison(): Promise<string> {
  return renderToStaticMarkup(
    await PricingComparison({ tiers: catalogTiers() })
  );
}

describe('PricingComparison (tabla comparativa)', () => {
  it('renderiza una tabla semántica con caption, headers con scope y wrapper accesible', async () => {
    const html = await renderComparison();
    expect(html).toContain('<table');
    expect(html).toContain('<caption');
    expect(html).toContain(pricing.comparisonTitle);
    expect(html).toContain('scope="col"');
    expect(html).toContain('scope="row"');
    expect(html).toContain('scope="rowgroup"');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-w-');
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain(
      `aria-label="${pricing.comparisonRegionLabel}"`
    );
    expect(html).toContain(pricing.planColumnLabel);
    expect(html).toContain(pricing.scrollHint);
    expect(html).toContain('sticky left-0');
    expect(html).toContain('bg-[#FFFBEB]');
  });

  it('compara precios incrementales, límites y trial de los 4 planes', async () => {
    const html = await renderComparison();
    for (const row of [
      pricing.rows.monthlyPrice,
      pricing.rows.annualPrice,
      pricing.rows.annualSavings,
      pricing.rows.extraSeat,
      pricing.rows.seats,
      pricing.rows.whatsappConversations,
      pricing.rows.aiConversations,
      pricing.rows.aiReplies,
      pricing.rows.trial,
    ]) {
      expect(html).toContain(row);
    }
    expect(html).toContain('$90.000/mo');
    expect(html).toContain('$990.000 per year (1 month free)');
    expect(html).toContain('You save $90.000 a year');
    expect(html).toContain('$150.000/mo');
    expect(html).toContain('$1.650.000 per year (1 month free)');
    expect(html).toContain('You save $150.000 a year');
    expect(html).toContain('$249.000/mo');
    expect(html).toContain('$2.739.000 per year (1 month free)');
    expect(html).toContain('You save $249.000 a year');
    expect(html).toContain('$69.000/mo or $759.000/year');
    expect(html).toContain(pricing.notApplicable);
    expect(html).toContain(pricing.trialNotApplicable);
    expect(html).toContain('1 team user');
    expect(html).toContain('2 team users');
    expect(html).toContain('5 team users');
    expect(html).toContain('2 users included');
    expect(html).not.toContain(
      '2 users included · additional $69.000/mo'
    );
    expect(html).toContain('50 WhatsApp conversations per month');
    expect(html).toContain('200 WhatsApp conversations per month');
    expect(html).toContain('500 WhatsApp conversations per month');
    expect(html).toContain('Unlimited WhatsApp conversations');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain('Up to 10 AI replies per chat');
    expect(html).toContain(
      'Configurable AI replies per chat (10 by default)'
    );
    expect(html).toContain('15 days');
    expect(html).toContain('20 days');
    expect(html).not.toContain('Unlimited users');
    expect(html).not.toMatch(/agents? included/i);
  });

  it('marca módulos incluidos con Check/X aria-hidden, texto sr-only y X de alto contraste', async () => {
    const html = await renderComparison();
    expect(html).toContain(pricing.comparisonModulesTitle);
    for (const mod of [
      modules.crm_ai,
      modules.collections,
      modules.scheduling,
      modules.dian,
      modules.parser,
      modules.broadcasts,
    ]) {
      expect(html).toContain(mod);
    }
    expect(html).toContain(pricing.comparisonIncluded);
    expect(html).toContain(pricing.comparisonNotIncluded);
    expect(html).toContain('aria-hidden="true"');
    // Los X usan el ámbar sólido (>=3:1), no /60.
    expect(html).not.toContain('text-[#92400E]/60');
    expect(html).toContain('text-[#92400E]');
    // 13 checks (1+2+4+6 módulos) y 11 X (5+4+2+0) en el catálogo espejo.
    expect(html.split(`>${pricing.comparisonIncluded}<`)).toHaveLength(14);
    expect(html.split(`>${pricing.comparisonNotIncluded}<`)).toHaveLength(12);
  });
});
