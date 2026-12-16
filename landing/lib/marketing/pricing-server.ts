// ============================================================
// Carga server-side de los tiers públicos — compartida por la home
// (`/`) y `/pricing`. Ambas rutas son públicas y se revalidan con
// ISR (revalidate=300): leen la tabla `plans` con el cliente
// anónimo (sin cookies → render cacheable) y caen al catálogo espejo
// si Supabase falla o no hay env.
// ============================================================

import {
  loadPricingTiers,
  planRowsSource,
  type PlanRowsClient,
  type PricingTier,
} from '@/lib/marketing/pricing';
import { createAnonClient } from '@/lib/supabase/anon';

export async function loadPublicPricingTiers(): Promise<PricingTier[]> {
  // Cast puntual: la verificación estructural SupabaseClient →
  // PlanRowsClient revienta los genéricos de supabase-js (TS2589,
  // depth de instanciación). La forma real del chain
  // from().select().eq().order() la fijan los tests de
  // planRowsSource; acá solo se compone en un único lugar.
  const client = createAnonClient() as unknown as PlanRowsClient | null;
  return loadPricingTiers(planRowsSource(client));
}
