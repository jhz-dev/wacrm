import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PricingTiers } from '@/components/marketing/pricing-tiers';
import {
  catalogTiers,
  toPricingTiers,
  type PlanRow,
  type PricingTier,
} from '@/lib/marketing/pricing';
import { createClient } from '@/lib/supabase/server';

// ============================================================
// /pricing pública — planes activos leídos de Supabase en un
// server component (sin server actions, sin API intermedia: la
// política `plans_read_active` de 061 permite el SELECT anónimo).
//
// Fallback honesto: si la DB no responde (o no hay env), se usa
// `catalogTiers()` — el espejo TS del seed 061 cuya paridad con
// la migración ya garantiza plans.test.ts. El visitante nunca ve
// una página de precios vacía.
// ============================================================

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing');
  return {
    title: { absolute: t('meta.pricingTitle') },
    description: t('meta.pricingDescription'),
  };
}

async function loadTiers(): Promise<PricingTier[]> {
  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  ) {
    return catalogTiers();
  }
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('plans')
      .select(
        'id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, sort_order'
      )
      .eq('is_active', true)
      .order('sort_order');

    if (error) {
      console.error('[pricing] consulta de planes falló:', error.message);
      return catalogTiers();
    }
    const tiers = toPricingTiers((data ?? []) as PlanRow[]);
    return tiers.length > 0 ? tiers : catalogTiers();
  } catch (err) {
    console.error('[pricing] no se pudo leer la tabla plans:', err);
    return catalogTiers();
  }
}

export default async function PricingPage() {
  const t = await getTranslations('Marketing');
  const tiers = await loadTiers();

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
