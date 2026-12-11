// ============================================================
// Catálogo de planes — espejo del src/lib/billing/plans.ts del app
// (que a su vez espeja el seed de la migración 061).
//
// En la landing este catálogo es el FALLBACK de /pricing cuando el
// build no tiene env de Supabase (o la consulta falla): la página
// pública nunca debe verse vacía. Los números NO se cambian acá:
// la fuente de verdad es la tabla `plans` (migración 061) y el
// catálogo del app; plans.test.ts fija estos valores para que un
// cambio accidental en cualquiera de los dos espejos falle en CI.
//
// ⚠ El build del landing hornea estos precios en el HTML estático:
// cambiar precios en la DB requiere REBUILD + redeploy del landing
// (ver landing/README.md).
// ============================================================

import { isPlanId, type Plan, type PlanId } from "./types";

/** D3: cada tier prueba su propio set de módulos. */
export const TRIAL_DAYS: Record<PlanId, number> = {
  starter: 15,
  pro: 20,
  business: 20,
};

export const PLANS: Plan[] = [
  {
    id: "starter",
    name: "Starter",
    priceCopMonthly: 90_000,
    priceCopYearly: 900_000,
    modules: ["crm_ai", "collections"],
    maxAgents: 2,
    maxConversationsMo: 1_000,
    trialDays: TRIAL_DAYS.starter,
  },
  {
    id: "pro",
    name: "Pro",
    priceCopMonthly: 150_000,
    priceCopYearly: 1_500_000,
    modules: ["crm_ai", "collections", "scheduling"],
    maxAgents: null,
    maxConversationsMo: null,
    trialDays: TRIAL_DAYS.pro,
  },
  {
    id: "business",
    name: "Business",
    priceCopMonthly: 200_000,
    priceCopYearly: 2_000_000,
    modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
    maxAgents: null,
    maxConversationsMo: null,
    trialDays: TRIAL_DAYS.business,
  },
];

/** Resolve por id; undefined para cualquier valor fuera del catálogo. */
export function getPlan(id: string): Plan | undefined {
  return isPlanId(id) ? PLANS.find((p) => p.id === id) : undefined;
}
