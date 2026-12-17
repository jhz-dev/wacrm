import { describe, expect, it } from 'vitest';

import { catalogTiers } from '@/lib/marketing/pricing';
import {
  annualPricingSummary,
  comparisonPricingRowMessage,
  comparisonRowMessage,
  tierAnnualSummary,
  tierExtraSeatAnnualSummary,
  tierLimitMessages,
} from './pricing-format';

const tiers = catalogTiers();
const starter = tiers.find((t) => t.id === 'starter')!;
const pro = tiers.find((t) => t.id === 'pro')!;
const business = tiers.find((t) => t.id === 'business')!;
const free = tiers.find((t) => t.id === 'free')!;

describe('annualPricingSummary (equivalencia y ahorro derivados)', () => {
  it('deriva equivalente mensual redondeado y ahorro anual del catálogo', () => {
    expect(annualPricingSummary(90_000, 990_000)).toEqual({
      monthlyEquivalent: 82_500,
      annualSavings: 90_000,
    });
    expect(annualPricingSummary(150_000, 1_650_000)).toEqual({
      monthlyEquivalent: 137_500,
      annualSavings: 150_000,
    });
    expect(annualPricingSummary(249_000, 2_739_000)).toEqual({
      monthlyEquivalent: 228_250,
      annualSavings: 249_000,
    });
  });

  it('redondea la equivalencia mensual cuando yearly/12 no es entero', () => {
    expect(annualPricingSummary(10_000, 110_000)).toEqual({
      monthlyEquivalent: 9_167,
      annualSavings: 10_000,
    });
  });

  it('deriva el ahorro del asiento extra de Business', () => {
    expect(annualPricingSummary(69_000, 759_000)).toEqual({
      monthlyEquivalent: 63_250,
      annualSavings: 69_000,
    });
    expect(tierExtraSeatAnnualSummary(business)?.annualSavings).toBe(69_000);
  });

  it('devuelve null sin precio anual válido', () => {
    expect(annualPricingSummary(90_000, null)).toBeNull();
    expect(annualPricingSummary(90_000, 0)).toBeNull();
    expect(annualPricingSummary(0, 0)).toBeNull();
    expect(tierAnnualSummary(free)).toBeNull();
  });

  it('los summaries de los planes pagos salen de sus precios', () => {
    expect(tierAnnualSummary(starter)?.annualSavings).toBe(90_000);
    expect(tierAnnualSummary(pro)?.annualSavings).toBe(150_000);
    expect(tierAnnualSummary(business)?.annualSavings).toBe(249_000);
  });
});

describe('tierLimitMessages — sin jerga ni duplicados', () => {
  it('Business no repite asientos ni BYOK en la lista de features', () => {
    const keys = tierLimitMessages(business).map((m) => m.key);
    expect(keys).not.toContain('pricing.seatsIncluded');
    expect(keys).not.toContain('pricing.byokIncluded');
    expect(keys).toContain('pricing.conversationsUnlimited');
    expect(keys).toContain('pricing.aiConversationsUnlimited');
    expect(keys).toContain('pricing.aiRepliesConfigurable');
  });

  it('Starter conserva asientos y límites sin BYOK', () => {
    const keys = tierLimitMessages(starter).map((m) => m.key);
    expect(keys).toContain('pricing.seatsValue');
    expect(keys).not.toContain('pricing.byokIncluded');
  });
});

describe('comparisonPricingRowMessage — filas incrementales de precio', () => {
  it('mensual, anual con (1 mes gratis) y ahorro derivado para pagos', () => {
    expect(comparisonPricingRowMessage('monthlyPrice', starter)).toEqual({
      key: 'pricing.monthlyPriceValue',
      values: { price: '$90.000' },
    });
    expect(comparisonPricingRowMessage('annualPrice', starter)).toEqual({
      key: 'pricing.annualPriceValue',
      values: { price: '$990.000' },
    });
    expect(comparisonPricingRowMessage('annualSavings', starter)).toEqual({
      key: 'pricing.annualSavingsValue',
      values: { savings: '$90.000' },
    });
  });

  it('Free muestra Gratis / No aplica', () => {
    expect(comparisonPricingRowMessage('monthlyPrice', free)).toEqual({
      key: 'pricing.freePrice',
    });
    expect(comparisonPricingRowMessage('annualPrice', free)).toEqual({
      key: 'pricing.notApplicable',
    });
    expect(comparisonPricingRowMessage('annualSavings', free)).toEqual({
      key: 'pricing.notApplicable',
    });
    expect(comparisonPricingRowMessage('extraSeat', free)).toEqual({
      key: 'pricing.notApplicable',
    });
  });

  it('asiento adicional solo aplica a Business con mensual y anual', () => {
    expect(comparisonPricingRowMessage('extraSeat', starter)).toEqual({
      key: 'pricing.notApplicable',
    });
    expect(comparisonPricingRowMessage('extraSeat', business)).toEqual({
      key: 'pricing.extraSeatValue',
      values: { monthly: '$69.000', yearly: '$759.000' },
    });
  });

  it('fila de prueba: Free usa "No aplica (gratis para siempre)"', () => {
    expect(comparisonRowMessage('trial', free)).toEqual({
      key: 'pricing.trialNotApplicable',
    });
    expect(comparisonRowMessage('trial', starter)).toEqual({
      key: 'pricing.trialDaysValue',
      values: { days: 15 },
    });
  });
});
