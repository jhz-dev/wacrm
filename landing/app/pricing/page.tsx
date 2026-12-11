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
// ⚠ BUILD TIME (static export): el landing se prerendera a HTML
// plano con `output: "export"`, así que la consulta a Supabase
// corre UNA vez durante `next build` y los precios quedan horneados
// en `landing/out`. Cambiar precios en la tabla `plans` requiere
// REBUILD + redeploy del landing (en el app esto era ISR de 5 min
// con `export const revalidate = 300` — el export no tiene
// runtime, y los precios cambian por migración, no por minuto).
// ============================================================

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
