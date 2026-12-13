import { getTranslations } from 'next-intl/server';
import { Check } from 'lucide-react';

import { appUrl } from '@/lib/app-url';
import { formatCop } from '@/lib/currency';
import type { PricingTier } from '@/lib/marketing/pricing';

// ============================================================
// Grilla pública de planes (/pricing) — presentacional: recibe
// los tiers ya mapeados y validados por @/lib/marketing/pricing
// (desde Supabase en el build o desde el catálogo espejo) y los
// renderiza en COP. El CTA cruza al signup del APP (absoluto vía
// appUrl()), donde el usuario elige su tier (el signup aún no
// acepta preselección por query — sin params fantasma).
// "Más popular" resalta el tier pro (el del medio).
// ============================================================

export async function PricingTiers({ tiers }: { tiers: PricingTier[] }) {
  const t = await getTranslations('Marketing');

  return (
    <div className="grid gap-6 md:grid-cols-3">
      {tiers.map((tier) => {
        const featured = tier.id === 'pro';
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

            <h2 className="text-lg font-semibold text-[#065F46]">
              {tier.name}
            </h2>
            <p className="mt-3 text-3xl font-extrabold tracking-tight text-[#065F46]">
              {formatCop(tier.priceCopMonthly)}
              <span className="text-sm font-medium text-[#92400E]">
                {t('pricing.perMonth')}
              </span>
            </p>
            {tier.priceCopYearly != null ? (
              <p className="mt-1 text-xs text-[#92400E]">
                {t('pricing.yearlyNote', {
                  price: formatCop(tier.priceCopYearly),
                })}
              </p>
            ) : null}
            <p className="mt-3 inline-flex w-fit rounded-full bg-[#D97706]/10 px-3 py-1 text-xs font-semibold text-[#92400E]">
              {t('pricing.trialNote', { days: tier.trialDays })}
            </p>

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
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-[#065F46]"
                  aria-hidden
                />
                {tier.maxAgents == null
                  ? t('pricing.agentsUnlimited')
                  : t('pricing.agentsValue', { max: tier.maxAgents })}
              </li>
              <li className="flex items-start gap-2">
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-[#065F46]"
                  aria-hidden
                />
                {tier.maxConversationsMo == null
                  ? t('pricing.conversationsUnlimited')
                  : t('pricing.conversationsValue', {
                      max: tier.maxConversationsMo,
                    })}
              </li>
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
  );
}
