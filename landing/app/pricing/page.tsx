import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PricingComparison } from '@/components/marketing/pricing-comparison';
import { PricingTiers } from '@/components/marketing/pricing-tiers';
import { loadPublicPricingTiers } from '@/lib/marketing/pricing-server';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';

// ============================================================
// /pricing pública — planes activos leídos de Supabase en un
// server component (sin server actions, sin API intermedia: la
// política `plans_read_active` de 061 no tiene cláusula TO y
// permite el SELECT anónimo).
//
// Todo el comportamiento de carga (mapeo, validación y fallback al
// catálogo espejo) vive en @/lib/marketing/pricing y está testeado
// ahí; la home y esta página comparten el loader en
// @/lib/marketing/pricing-server. Sin env de Supabase el cliente
// anon es null → catálogo espejo. El visitante nunca ve una página
// de precios vacía.
//
// ISR: la página se regenera en background cada 5 min, así que un
// cambio en la tabla `plans` se ve sin rebuild ni redeploy. El
// `revalidate` del layout (300) cubre al resto del sitio; esta
// declaración es explícita para que nadie la borre sin ver el efecto:
// sin ella, Next puede servir la versión estática con `s-maxage` de
// un año y el precio nuevo no llega nunca.
//
// Si Supabase no responde o está pausado, la regeneración falla y
// Next sigue sirviendo la última copia válida — el visitante no ve un
// error. El fetch del anon client tiene timeout propio (8s) para que
// una base pausada no deje colgada la regeneración.
// ============================================================

export const revalidate = 300;

const FAQ_ITEMS = [
  { question: 'pricing.faq.q1', answer: 'pricing.faq.a1' },
  { question: 'pricing.faq.q2', answer: 'pricing.faq.a2' },
  { question: 'pricing.faq.q3', answer: 'pricing.faq.a3' },
  { question: 'pricing.faq.q4', answer: 'pricing.faq.a4' },
  { question: 'pricing.faq.q5', answer: 'pricing.faq.a5' },
  { question: 'pricing.faq.q6', answer: 'pricing.faq.a6' },
] as const;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing');
  const title = t('meta.pricingTitle');
  const description = t('meta.pricingDescription');
  const url = canonicalUrl('/pricing');
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url ?? undefined },
    // Sin openGraph.images: ver el comentario en (marketing)/page.tsx.
    openGraph: {
      type: 'website',
      siteName: SITE_NAME,
      locale: OG_LOCALE,
      title,
      description,
      url: url ?? undefined,
    },
    twitter: {
      card: 'summary',
      title,
      description,
    },
  };
}

export default async function PricingPage() {
  const t = await getTranslations('Marketing');
  const tiers = await loadPublicPricingTiers();
  const cards = await PricingTiers({ tiers });
  const comparison = await PricingComparison({ tiers });

  return (
    <section className="px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-6xl">
        <h1 className="text-center text-3xl font-extrabold tracking-tight text-[#065F46] sm:text-4xl">
          {t('pricing.title')}
        </h1>
        <p className="mx-auto mt-4 max-w-xl text-center text-base leading-relaxed text-[#92400E]">
          {t('pricing.subtitle')}
        </p>
        <div className="mt-12">{cards}</div>
        {comparison}
        <section className="mt-16" aria-labelledby="pricing-faq-title">
          <h2
            id="pricing-faq-title"
            className="text-balance text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl"
          >
            {t('pricing.faq.title')}
          </h2>
          <div className="mx-auto mt-6 max-w-3xl space-y-3">
            {FAQ_ITEMS.map((item) => (
              <details
                key={item.question}
                className="rounded-xl border border-[#065F46]/15 bg-[#FFFBEB] p-4"
              >
                <summary className="cursor-pointer text-base font-semibold text-[#065F46]">
                  {t(item.question)}
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-[#92400E]">
                  {t(item.answer)}
                </p>
              </details>
            ))}
          </div>
        </section>
      </div>
    </section>
  );
}
