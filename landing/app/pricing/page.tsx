import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PricingTiers } from '@/components/marketing/pricing-tiers';
import {
  loadPricingTiers,
  planRowsSource,
  type PlanRowsClient,
} from '@/lib/marketing/pricing';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';
import { createAnonClient } from '@/lib/supabase/anon';

// ============================================================
// /pricing pública — planes activos leídos de Supabase en un
// server component (sin server actions, sin API intermedia: la
// política `plans_read_active` de 061 no tiene cláusula TO y
// permite el SELECT anónimo).
//
// Todo el comportamiento de carga (mapeo, validación y fallback al
// catálogo espejo del seed 061) vive en @/lib/marketing/pricing y
// está testeado ahí; esta página solo compone la fuente. Sin env
// de Supabase el cliente anon es null → catálogo espejo. El
// visitante nunca ve una página de precios vacía.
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
  // Cast puntual: la verificación estructural SupabaseClient →
  // PlanRowsClient revienta los genéricos de supabase-js (TS2589,
  // depth de instanciación). La forma real del chain
  // from().select().eq().order() la fijan los tests de
  // planRowsSource; acá solo se compone.
  const tiers = await loadPricingTiers(
    planRowsSource(createAnonClient() as unknown as PlanRowsClient | null)
  );

  return (
    <section className="px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-6xl">
        <h1 className="text-center text-3xl font-extrabold tracking-tight text-[#065F46] sm:text-4xl">
          {t('pricing.title')}
        </h1>
        <p className="mx-auto mt-4 max-w-xl text-center text-base leading-relaxed text-[#92400E]">
          {t('pricing.subtitle')}
        </p>
        <div className="mt-12">
          <PricingTiers tiers={tiers} />
        </div>
      </div>
    </section>
  );
}
