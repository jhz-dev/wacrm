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

export function seatsMessage(tier: PricingTier): PricingMessage {
  if (tier.extraSeatPriceCopMonthly != null) {
    return {
      key: 'pricing.seatsIncludedWithExtra',
      values: {
        included: tier.includedSeats,
        extra: formatCop(tier.extraSeatPriceCopMonthly),
      },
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

/** Límites visibles de una card: asientos, WhatsApp, IA y respuestas. */
export function tierLimitMessages(tier: PricingTier): PricingMessage[] {
  const messages = [
    seatsMessage(tier),
    whatsappConversationsMessage(tier),
    aiConversationsMessage(tier),
  ];
  const replies = aiRepliesMessage(tier);
  if (replies) messages.push(replies);
  if (tier.allowByok) messages.push({ key: 'pricing.byokIncluded' });
  return messages;
}

/** La nota fair-use se muestra si algún tier tiene IA ilimitada. */
export function hasFairUse(tiers: PricingTier[]): boolean {
  return tiers.some((tier) => tier.aiConversationsMo == null);
}

export const COMPARISON_LIMIT_ROWS = [
  'seats',
  'whatsappConversations',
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
    case 'aiConversations':
      return aiConversationsMessage(tier);
    case 'aiReplies':
      return aiRepliesMessage(tier);
    case 'trial':
      if (tier.isFree || tier.trialDays <= 0) {
        return { key: 'pricing.freeForever' };
      }
      return {
        key: 'pricing.trialDaysValue',
        values: { days: tier.trialDays },
      };
  }
}
