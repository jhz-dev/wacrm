import { getLocale, getTranslations } from 'next-intl/server';
import { Check } from 'lucide-react';

import { appUrl } from '@/lib/app-url';
import { formatCop } from '@/lib/currency';
import {
  hasFairUse,
  localizePricingValues,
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
// APP (absoluto vía appUrl()). "Más popular" resalta el tier pro.
//
// La copia de límites sale de pricing-format.ts (mismos helpers que
// la tabla comparativa): usuarios del equipo (no "agentes"),
// conversaciones de WhatsApp/mes, conversaciones con IA/mes y
// respuestas por conversación. Ningún número inventado: todo viene
// del tier; el cap interno de mensajes IA de Business no se renderiza.
// ============================================================

export async function PricingTiers({
  tiers,
  headingLevel = 'h2',
}: {
  tiers: PricingTier[];
  headingLevel?: 'h2' | 'h3';
}) {
  const t = await getTranslations('Marketing');
  const locale = await getLocale();

  return (
    <div>
      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-4">
        {tiers.map((tier) => {
          const featured = tier.id === 'pro';
          const titleClass = 'text-lg font-semibold text-[#065F46]';
          return (
            <div
              key={tier.id}
              className={`relative flex flex-col rounded-2xl border bg-[#FFFBEB] p-6 shadow-sm ${
                featured
                  ? 'border-[#D97706] ring-2 ring-[#D97706]/40'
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
              {tier.isFree ? (
                <p className="mt-3 text-3xl font-extrabold tracking-tight text-[#065F46]">
                  {t('pricing.freePrice')}
                </p>
              ) : (
                <>
                  <p className="mt-3 text-3xl font-extrabold tracking-tight text-[#065F46]">
                    {formatCop(tier.priceCopMonthly)}
                    <span className="text-sm font-medium text-[#92400E]">
                      {t('pricing.perMonth')}
                    </span>
                  </p>
                  {tier.extraSeatPriceCopMonthly != null ? (
                    <p className="mt-1 text-xs text-[#92400E]">
                      {t('pricing.businessMonthlyNote', {
                        included: tier.includedSeats,
                        extra: formatCop(tier.extraSeatPriceCopMonthly),
                      })}
                    </p>
                  ) : null}
                </>
              )}
              {!tier.isFree && tier.priceCopYearly != null ? (
                tier.extraSeatPriceCopYearly != null ? (
                  <p className="mt-1 text-xs text-[#92400E]">
                    {t('pricing.businessYearlyNote', {
                      price: formatCop(tier.priceCopYearly),
                      included: tier.includedSeats,
                      extra: formatCop(tier.extraSeatPriceCopYearly),
                    })}
                  </p>
                ) : (
                  <p className="mt-1 text-xs text-[#92400E]">
                    {t('pricing.yearlyNote', {
                      price: formatCop(tier.priceCopYearly),
                    })}
                  </p>
                )
              ) : null}
              {(() => {
                const trial = trialMessage(tier);
                return (
                  <p className="mt-3 inline-flex w-fit rounded-full bg-[#D97706]/10 px-3 py-1 text-xs font-semibold text-[#92400E]">
                    {t(
                      trial.key,
                      localizePricingValues(trial.values, locale)
                    )}
                  </p>
                );
              })()}

              <p className="mt-6 text-xs font-semibold tracking-wide text-[#92400E] uppercase">
                {t('pricing.modulesTitle')}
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

              <a
                href={appUrl('/signup')}
                className={`mt-8 rounded-lg px-4 py-3 text-center text-sm font-semibold transition-colors ${
                  featured
                    ? 'bg-[#92400E] text-[#FFFBEB] hover:bg-[#92400E]/90'
                    : 'bg-[#065F46] text-[#FFFBEB] hover:bg-[#065F46]/90'
                }`}
              >
                {t('pricing.cta')}
              </a>
            </div>
          );
        })}
      </div>
      {hasFairUse(tiers) ? (
        <p className="mx-auto mt-6 max-w-2xl text-center text-xs leading-relaxed text-[#92400E]">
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
