import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PricingTiers } from '@/components/marketing/pricing-tiers';
import {
  loadPricingTiers,
  type PlanRow,
  type PlanRowsSource,
} from '@/lib/marketing/pricing';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';
import { createClient } from '@/lib/supabase/server';

// ============================================================
// /pricing pública — planes activos leídos de Supabase en un
// server component (sin server actions, sin API intermedia: la
// política `plans_read_active` de 061 permite el SELECT anónimo).
//
// Todo el comportamiento de carga (mapeo, validación y fallback al
// catálogo espejo del seed 061) vive en @/lib/marketing/pricing y
// está testeado ahí; esta página solo arma la fuente de datos.
// Sin env de Supabase la fuente es null → catálogo espejo. El
// visitante nunca ve una página de precios vacía.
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

function supabasePlanSource(): PlanRowsSource | null {
  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  ) {
    return null;
  }
  return async () => {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('plans')
      .select(
        'id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, sort_order'
      )
      .eq('is_active', true)
      .order('sort_order');
    return {
      rows: (data ?? null) as PlanRow[] | null,
      error: error ? error.message : null,
    };
  };
}

export default async function PricingPage() {
  const t = await getTranslations('Marketing');
  const tiers = await loadPricingTiers(supabasePlanSource());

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
