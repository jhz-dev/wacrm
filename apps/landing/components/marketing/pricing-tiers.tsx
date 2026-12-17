import { getLocale, getTranslations } from 'next-intl/server';
import Link from 'next/link';
import { Check } from 'lucide-react';

import { appUrl } from '@/lib/app-url';
import { formatCop } from '@/lib/currency';
import {
  hasFairUse,
  localizePricingValues,
  tierAnnualSummary,
  tierExtraSeatAnnualSummary,
  tierLimitMessages,
  trialMessage,
} from '@/lib/marketing/pricing-format';
import type { PricingTier } from '@/lib/marketing/pricing';

// ============================================================
// Grilla pública de planes — presentacional: recibe los tiers ya
// mapeados y validados por @/lib/marketing/pricing (desde Supabase
// vía ISR o desde el catálogo espejo) y los renderiza en COP.
//
// Se reutiliza en la home (headingLevel h3, bajo el h2 de sección) y
// en /pricing (h2 por card, bajo el h1). El CTA cruza al signup del
// APP (absoluto vía appUrl()) con intención de plan y período. "Más
// popular" resalta el tier pro.
//
// La copia de límites sale de pricing-format.ts (mismos helpers que
// la tabla comparativa): usuarios del equipo (no "agentes"),
// conversaciones de WhatsApp/mes, conversaciones con IA/mes y
// respuestas de IA por chat. Ningún número inventado: todo viene del
// tier; el cap interno de mensajes IA de Business no se renderiza.
// ============================================================

export async function PricingTiers({
  tiers,
  headingLevel = 'h2',
  faqHref = '#faq-q3',
}: {
  tiers: PricingTier[];
  headingLevel?: 'h2' | 'h3';
  /** Ancla a la FAQ de "conversación con IA" (la home apunta a /pricing#faq-q3). */
  faqHref?: string;
}) {
  const t = await getTranslations('Marketing');
  const locale = await getLocale();

  return (
    <div>
      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-4">
        {tiers.map((tier) => {
          const featured = tier.id === 'pro';
          const titleClass = 'text-lg font-semibold text-[#065F46]';
          const yearly = tierAnnualSummary(tier);
          const extraSeatYearly = tierExtraSeatAnnualSummary(tier);
          const ctaLabel = tier.isFree
            ? t('pricing.freeCta')
            : t('pricing.trialCta', { days: tier.trialDays });
          const ctaHref = tier.isFree
            ? appUrl('/signup?plan=free')
            : appUrl(`/signup?plan=${tier.id}`);
          return (
            <div
              key={tier.id}
              className={`relative flex flex-col rounded-2xl border bg-[#FFFBEB] p-6 shadow-sm ${
                featured
                  ? 'border-[#D97706] ring-2 ring-[#D97706]/60'
                  : 'border-[#065F46]/15'
              }`}
            >
              {featured ? (
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-[#92400E] px-3 py-1 text-xs font-bold text-[#FFFBEB]">
                  {t('pricing.featured')}
                </span>
              ) : null}

              {headingLevel === 'h3' ? (
                <h3 className={titleClass}>{tier.name}</h3>
              ) : (
                <h2 className={titleClass}>{tier.name}</h2>
              )}
              <p className="mt-1 min-h-9 text-xs leading-snug text-[#92400E]">
                {t(`pricing.audience.${tier.id}`)}
              </p>

              <div className="mt-3 flex flex-col md:min-h-[15.5rem]">
                {tier.isFree ? (
                  <p className="text-3xl font-extrabold tracking-tight text-[#065F46]">
                    {t('pricing.freeForever')}
                  </p>
                ) : (
                  <>
                    <p className="text-3xl font-extrabold tracking-tight text-[#065F46]">
                      {formatCop(tier.priceCopMonthly)}
                      <span className="text-sm font-medium text-[#92400E]">
                        {t('pricing.perMonth')}
                      </span>
                    </p>
                    {tier.priceCopYearly != null && yearly != null ? (
                      <div className="mt-2 flex flex-col gap-0.5">
                        <p className="text-sm font-semibold text-[#065F46]">
                          {t('pricing.yearlyNote', {
                            price: formatCop(tier.priceCopYearly),
                          })}
                        </p>
                        <p className="text-xs leading-snug text-[#92400E]">
                          {t('pricing.yearlyEquivalent', {
                            monthly: formatCop(yearly.monthlyEquivalent),
                            savings: formatCop(yearly.annualSavings),
                          })}
                        </p>
                        <Link
                          href={appUrl(
                            `/signup?plan=${tier.id}&interval=yearly`
                          )}
                          className="inline-flex min-h-11 w-fit items-center text-xs font-semibold text-[#065F46] underline underline-offset-4 transition-colors hover:text-[#92400E]"
                        >
                          {t('pricing.yearlyCta')}
                        </Link>
                      </div>
                    ) : null}
                    {tier.extraSeatPriceCopMonthly != null &&
                    tier.extraSeatPriceCopYearly != null ? (
                      <p className="mt-2 text-sm leading-snug text-[#92400E]">
                        {t('pricing.businessSeatNote', {
                          included: tier.includedSeats,
                          monthly: formatCop(tier.extraSeatPriceCopMonthly),
                          yearly: formatCop(tier.extraSeatPriceCopYearly),
                          savings: formatCop(
                            extraSeatYearly?.annualSavings ?? 0
                          ),
                        })}
                      </p>
                    ) : null}
                  </>
                )}
                {!tier.isFree
                  ? (() => {
                      const trial = trialMessage(tier);
                      return (
                        <p className="mt-auto inline-flex w-fit rounded-full bg-[#D97706]/10 px-3 py-1 text-xs font-semibold text-[#92400E]">
                          {t(
                            trial.key,
                            localizePricingValues(trial.values, locale)
                          )}
                        </p>
                      );
                    })()
                  : null}
              </div>

              <p className="mt-6 text-xs font-semibold tracking-wide text-[#92400E] uppercase">
                {t('pricing.includesTitle')}
              </p>
              <ul className="mt-3 flex flex-col gap-2 text-sm text-[#92400E]">
                {tier.modules.map((mod) => (
                  <li key={mod} className="flex items-start gap-2">
                    <Check
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#065F46]"
                      aria-hidden
                    />
                    {t(`modules.${mod}`)}
                  </li>
                ))}
                {tierLimitMessages(tier).map((message) => (
                  <li key={message.key} className="flex items-start gap-2">
                    <Check
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#065F46]"
                      aria-hidden
                    />
                    {t(
                      message.key,
                      localizePricingValues(message.values, locale)
                    )}
                  </li>
                ))}
              </ul>

              <div className="mt-auto pt-6">
                <a
                  href={ctaHref}
                  aria-label={t('pricing.ctaAria', {
                    action: ctaLabel,
                    plan: tier.name,
                  })}
                  className={`inline-flex min-h-11 w-full items-center justify-center rounded-lg px-4 py-3 text-center text-sm font-semibold transition-colors ${
                    featured
                      ? 'bg-[#92400E] text-[#FFFBEB] hover:bg-[#92400E]/90'
                      : 'bg-[#065F46] text-[#FFFBEB] hover:bg-[#065F46]/90'
                  }`}
                >
                  {ctaLabel}
                </a>
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-6 flex flex-col items-center gap-2 text-center">
        <p className="max-w-3xl text-sm font-medium text-[#065F46]">
          {t('pricing.reassurance')}
        </p>
        <p className="max-w-3xl text-xs leading-relaxed text-[#92400E]">
          {t('pricing.taxNote')}
        </p>
        <Link
          href={faqHref}
          className="inline-flex min-h-11 items-center text-xs font-semibold text-[#065F46] underline underline-offset-4 transition-colors hover:text-[#92400E]"
        >
          {t('pricing.aiConversationHelp')}
        </Link>
      </div>
      {hasFairUse(tiers) ? (
        <p className="mx-auto mt-4 max-w-2xl text-center text-xs leading-relaxed text-[#92400E]">
          {t('pricing.fairUseNote')}
        </p>
      ) : null}
      {tiers.some((tier) => tier.allowByok) ? (
        <p className="mx-auto mt-2 max-w-2xl text-center text-xs leading-relaxed text-[#92400E]">
          {t('pricing.byokBusinessOnly')}
        </p>
      ) : null}
    </div>
  );
}
