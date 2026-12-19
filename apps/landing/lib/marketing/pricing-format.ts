// ============================================================
// Formato compartido de límites de planes — cards y comparativa
// consumen estos helpers puros para que la copia no diverja entre
// la home, /pricing y la tabla.
//
// Las funciones devuelven key + valores ICU relativos a `pricing.*`
// del catálogo `Marketing`; el componente los traduce con
// `getTranslations('Marketing')`. No hay strings hardcodeados acá:
// todo el copy vive en los 4 locales.
// ============================================================

import { formatCop } from '@/lib/currency';
import type { PricingTier } from '@/lib/marketing/pricing';

export interface PricingMessage {
  key: string;
  values?: Record<string, string | number>;
}

/** Default de respuestas por conversación cuando el dato viene null. */
export const DEFAULT_AI_MAX_PER_CONVERSATION = 10;

/**
 * Número formateado con el locale público. `es` es Colombia-first:
 * se formatea como es-CO para que 1000 -> "1.000" (agrupación
 * colombiana), no "1000" como el locale genérico `es` de ICU.
 */
export function formatPricingNumber(value: number, locale: string): string {
  const resolved = locale === 'es' ? 'es-CO' : locale;
  return new Intl.NumberFormat(resolved).format(value);
}

/** Pre-formatea los valores numéricos ICU antes de pasarlos al traductor. */
export function localizePricingValues(
  values: PricingMessage['values'],
  locale: string
): Record<string, string> | undefined {
  if (!values) return undefined;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === 'number' ? formatPricingNumber(value, locale) : value,
    ])
  );
}

export interface AnnualPricingSummary {
  /** Equivalente mensual aproximado (priceCopYearly / 12, redondeado). */
  monthlyEquivalent: number;
  /** Ahorro absoluto frente a 12 meses pagando mensual. */
  annualSavings: number;
}

/**
 * Deriva la equivalencia mensual y el ahorro anual del precio anual.
 * Nunca hardcodea cifras: sale de los precios del tier (catálogo DB o
 * espejo TS). Devuelve null si no hay precio anual válido.
 */
export function annualPricingSummary(
  monthly: number,
  yearly: number | null | undefined
): AnnualPricingSummary | null {
  if (
    yearly == null ||
    !Number.isFinite(monthly) ||
    !Number.isFinite(yearly) ||
    monthly < 0 ||
    yearly <= 0
  ) {
    return null;
  }
  return {
    monthlyEquivalent: Math.round(yearly / 12),
    annualSavings: Math.max(monthly * 12 - yearly, 0),
  };
}

export function tierAnnualSummary(
  tier: PricingTier
): AnnualPricingSummary | null {
  return annualPricingSummary(tier.priceCopMonthly, tier.priceCopYearly);
}

export function tierExtraSeatAnnualSummary(
  tier: PricingTier
): AnnualPricingSummary | null {
  if (
    tier.extraSeatPriceCopMonthly == null ||
    tier.extraSeatPriceCopYearly == null
  ) {
    return null;
  }
  return annualPricingSummary(
    tier.extraSeatPriceCopMonthly,
    tier.extraSeatPriceCopYearly
  );
}

export function seatsMessage(tier: PricingTier): PricingMessage {
  if (tier.extraSeatPriceCopMonthly != null) {
    return {
      key: 'pricing.seatsIncluded',
      values: { included: tier.includedSeats },
    };
  }
  if (tier.maxAgents == null) return { key: 'pricing.seatsUnlimited' };
  if (tier.maxAgents === 1) return { key: 'pricing.seatsValueOne' };
  return { key: 'pricing.seatsValue', values: { max: tier.maxAgents } };
}

export function whatsappConversationsMessage(
  tier: PricingTier
): PricingMessage {
  return tier.maxConversationsMo == null
    ? { key: 'pricing.conversationsUnlimited' }
    : {
        key: 'pricing.conversationsValue',
        values: { max: tier.maxConversationsMo },
      };
}

export function aiConversationsMessage(tier: PricingTier): PricingMessage {
  return tier.aiConversationsMo == null
    ? { key: 'pricing.aiConversationsUnlimited' }
    : {
        key: 'pricing.aiConversationsValue',
        values: { max: tier.aiConversationsMo },
      };
}

/** Límite de difusiones/mes; null cuando el plan no incluye el módulo. */
export function broadcastsMessage(tier: PricingTier): PricingMessage | null {
  if (!tier.modules.includes('broadcasts')) return null;
  return tier.maxBroadcastsMo == null
    ? { key: 'pricing.broadcastsUnlimited' }
    : {
        key: 'pricing.broadcastsValue',
        values: { max: tier.maxBroadcastsMo },
      };
}

export function aiRepliesMessage(tier: PricingTier): PricingMessage | null {
  if (tier.id === 'business') {
    return {
      key: 'pricing.aiRepliesConfigurable',
      values: {
        default:
          tier.aiMaxPerConversation ?? DEFAULT_AI_MAX_PER_CONVERSATION,
      },
    };
  }
  if (tier.aiMaxPerConversation == null) return null;
  return {
    key: 'pricing.aiRepliesValue',
    values: { max: tier.aiMaxPerConversation },
  };
}

export function trialMessage(tier: PricingTier): PricingMessage {
  if (tier.isFree || tier.trialDays <= 0) {
    return { key: 'pricing.freeForever' };
  }
  return { key: 'pricing.trialNote', values: { days: tier.trialDays } };
}

/**
 * Límites visibles de una card: asientos (salvo Business, que los
 * muestra en el bloque único de asiento bajo el precio), WhatsApp, IA
 * y respuestas. BYOK vive en el footnote y en la FAQ.
 */
export function tierLimitMessages(tier: PricingTier): PricingMessage[] {
  const messages: PricingMessage[] = [];
  if (tier.extraSeatPriceCopMonthly == null) {
    messages.push(seatsMessage(tier));
  }
  messages.push(whatsappConversationsMessage(tier));
  const broadcasts = broadcastsMessage(tier);
  if (broadcasts) messages.push(broadcasts);
  messages.push(aiConversationsMessage(tier));
  const replies = aiRepliesMessage(tier);
  if (replies) messages.push(replies);
  return messages;
}

/** La nota fair-use se muestra si algún tier tiene IA ilimitada. */
export function hasFairUse(tiers: PricingTier[]): boolean {
  return tiers.some((tier) => tier.aiConversationsMo == null);
}

export const COMPARISON_PRICING_ROWS = [
  'monthlyPrice',
  'annualPrice',
  'annualSavings',
  'extraSeat',
] as const;

export type ComparisonPricingRow = (typeof COMPARISON_PRICING_ROWS)[number];

export function comparisonPricingRowMessage(
  row: ComparisonPricingRow,
  tier: PricingTier
): PricingMessage | null {
  switch (row) {
    case 'monthlyPrice':
      if (tier.isFree) return { key: 'pricing.freePrice' };
      return {
        key: 'pricing.monthlyPriceValue',
        values: { price: formatCop(tier.priceCopMonthly) },
      };
    case 'annualPrice': {
      if (tier.isFree) return { key: 'pricing.notApplicable' };
      if (tier.priceCopYearly == null) return null;
      return {
        key: 'pricing.annualPriceValue',
        values: { price: formatCop(tier.priceCopYearly) },
      };
    }
    case 'annualSavings': {
      if (tier.isFree) return { key: 'pricing.notApplicable' };
      const summary = tierAnnualSummary(tier);
      if (!summary) return null;
      return {
        key: 'pricing.annualSavingsValue',
        values: { savings: formatCop(summary.annualSavings) },
      };
    }
    case 'extraSeat':
      if (
        tier.extraSeatPriceCopMonthly == null ||
        tier.extraSeatPriceCopYearly == null
      ) {
        return { key: 'pricing.notApplicable' };
      }
      return {
        key: 'pricing.extraSeatValue',
        values: {
          monthly: formatCop(tier.extraSeatPriceCopMonthly),
          yearly: formatCop(tier.extraSeatPriceCopYearly),
        },
      };
  }
}

export const COMPARISON_LIMIT_ROWS = [
  'seats',
  'whatsappConversations',
  'broadcasts',
  'aiConversations',
  'aiReplies',
  'trial',
] as const;

export type ComparisonLimitRow = (typeof COMPARISON_LIMIT_ROWS)[number];

export function comparisonRowMessage(
  row: ComparisonLimitRow,
  tier: PricingTier
): PricingMessage | null {
  switch (row) {
    case 'seats':
      return seatsMessage(tier);
    case 'whatsappConversations':
      return whatsappConversationsMessage(tier);
    case 'broadcasts':
      return broadcastsMessage(tier);
    case 'aiConversations':
      return aiConversationsMessage(tier);
    case 'aiReplies':
      return aiRepliesMessage(tier);
    case 'trial':
      if (tier.isFree || tier.trialDays <= 0) {
        return { key: 'pricing.trialNotApplicable' };
      }
      return {
        key: 'pricing.trialDaysValue',
        values: { days: tier.trialDays },
      };
  }
}
