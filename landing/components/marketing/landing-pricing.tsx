import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { PricingTiers } from '@/components/marketing/pricing-tiers';
import type { PricingTier } from '@/lib/marketing/pricing';

// ============================================================
// Sección de precios de la home — se inserta entre "Cómo funciona"
// y la banda de CTA final. Reutiliza PricingTiers (con h3 por card
// para respetar la jerarquía h2/h3) y enlaza a /pricing para la
// comparativa completa y las FAQ. Los tiers llegan desde la página
// (carga ISR compartida en pricing-server.ts).
// ============================================================

export async function LandingPricing({ tiers }: { tiers: PricingTier[] }) {
  const t = await getTranslations('Marketing');
  const cards = await PricingTiers({
    tiers,
    headingLevel: 'h3',
    faqHref: '/pricing#faq-q3',
  });

  return (
    <section className="border-t border-[#065F46]/10 bg-[#FFFBEB] px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-7xl">
        <h2 className="text-balance text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl">
          {t('pricing.title')}
        </h2>
        <p className="mx-auto mt-4 max-w-2xl text-center text-base leading-relaxed text-[#92400E]">
          {t('pricing.subtitle')}
        </p>
        <div className="mt-12">{cards}</div>
        <div className="mt-10 text-center">
          <Link
            href="/pricing"
            className="inline-flex rounded-lg border border-[#065F46]/20 px-5 py-3 text-sm font-semibold text-[#065F46] transition-colors hover:bg-[#065F46]/5"
          >
            {t('pricing.seeAllDetails')}
          </Link>
        </div>
      </div>
    </section>
  );
}
