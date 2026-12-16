/**
 * PricingComparison — tabla comparativa semántica de /pricing:
 * límites + módulos con Check/X aria-hidden y texto sr-only.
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
  it('renderiza una tabla semántica con caption y headers con scope', async () => {
    const html = await renderComparison();
    expect(html).toContain('<table');
    expect(html).toContain('<caption');
    expect(html).toContain(pricing.comparisonTitle);
    expect(html).toContain('scope="col"');
    expect(html).toContain('scope="row"');
    expect(html).toContain('scope="rowgroup"');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('min-w-');
  });

  it('compara los límites y el trial de los 4 planes', async () => {
    const html = await renderComparison();
    for (const row of [
      pricing.rows.seats,
      pricing.rows.whatsappConversations,
      pricing.rows.aiConversations,
      pricing.rows.aiReplies,
      pricing.rows.trial,
    ]) {
      expect(html).toContain(row);
    }
    expect(html).toContain('1 team user');
    expect(html).toContain('2 team users');
    expect(html).toContain('5 team users');
    expect(html).toContain('2 users included · additional $69.000/mo');
    expect(html).toContain('50 WhatsApp conversations per month');
    expect(html).toContain('200 WhatsApp conversations per month');
    expect(html).toContain('500 WhatsApp conversations per month');
    expect(html).toContain('Unlimited WhatsApp conversations');
    expect(html).toContain('30 AI conversations per month');
    expect(html).toContain('100 AI conversations per month');
    expect(html).toContain('Unlimited AI conversations (fair use)');
    expect(html).toContain('10 replies per conversation');
    expect(html).toContain(
      'Configurable replies per conversation (10 by default)'
    );
    expect(html).toContain(pricing.freeForever);
    expect(html).toContain('15 days');
    expect(html).toContain('20 days');
    expect(html).not.toContain('Unlimited users');
    expect(html).not.toMatch(/agents? included/i);
  });

  it('marca módulos incluidos con Check/X aria-hidden y texto sr-only', async () => {
    const html = await renderComparison();
    expect(html).toContain(pricing.modulesTitle);
    for (const mod of [
      modules.crm_ai,
      modules.collections,
      modules.scheduling,
      modules.dian,
      modules.parser,
    ]) {
      expect(html).toContain(mod);
    }
    expect(html).toContain(pricing.comparisonIncluded);
    expect(html).toContain(pricing.comparisonNotIncluded);
    expect(html).toContain('aria-hidden="true"');
    // 11 checks (1+2+3+5 módulos) y 9 X (4+3+2+0) en el catálogo espejo.
    expect(html.split(`>${pricing.comparisonIncluded}<`)).toHaveLength(12);
    expect(html.split(`>${pricing.comparisonNotIncluded}<`)).toHaveLength(10);
  });
});
