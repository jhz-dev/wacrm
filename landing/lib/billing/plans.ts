// ============================================================
// Catálogo de planes — espejo del src/lib/billing/plans.ts del app
// (que a su vez espeja el seed de la migración 106).
//
// En la landing este catálogo es el FALLBACK de /pricing y de la
// sección de precios de la home cuando Supabase no responde o no hay
// env (ver lib/marketing/pricing.ts): la página pública nunca debe
// verse vacía. Los números NO se cambian acá: la fuente de verdad es
// la tabla `plans` y el catálogo del app; plans.test.ts fija estos
// valores para que cualquier drift falle en CI.
//
// ISR: un cambio en la tabla `plans` se refleja en ≤5 min sin rebuild
// (revalidate=300 en layout, home y /pricing; ver landing/README.md).
// ============================================================

import { isPlanId, type Plan, type PlanId } from "./types";

export const TRIAL_DAYS: Record<PlanId, number> = {
  free: 0,
  starter: 15,
  pro: 20,
  business: 20,
};

export const PLANS: Plan[] = [
  {
    id: "free",
    name: "Free",
    priceCopMonthly: 0,
    priceCopYearly: 0,
    modules: ["crm_ai"],
    maxAgents: 1,
    maxConversationsMo: 50,
    aiConversationsMo: 5,
    aiMessagesMo: null,
    aiMaxPerConversation: 10,
    isFree: true,
    allowByok: false,
    allowAiPacks: false,
    includedSeats: 1,
    extraSeatPriceCopMonthly: null,
    extraSeatPriceCopYearly: null,
    trialDays: TRIAL_DAYS.free,
  },
  {
    id: "starter",
    name: "Starter",
    priceCopMonthly: 90_000,
    priceCopYearly: 990_000,
    modules: ["crm_ai", "collections"],
    maxAgents: 2,
    maxConversationsMo: 200,
    aiConversationsMo: 30,
    aiMessagesMo: null,
    aiMaxPerConversation: 10,
    isFree: false,
    allowByok: false,
    allowAiPacks: true,
    includedSeats: 2,
    extraSeatPriceCopMonthly: null,
    extraSeatPriceCopYearly: null,
    trialDays: TRIAL_DAYS.starter,
  },
  {
    id: "pro",
    name: "Pro",
    priceCopMonthly: 150_000,
    priceCopYearly: 1_650_000,
    modules: ["crm_ai", "collections", "scheduling"],
    maxAgents: 5,
    maxConversationsMo: 500,
    aiConversationsMo: 100,
    aiMessagesMo: null,
    aiMaxPerConversation: 10,
    isFree: false,
    allowByok: false,
    allowAiPacks: true,
    includedSeats: 5,
    extraSeatPriceCopMonthly: null,
    extraSeatPriceCopYearly: null,
    trialDays: TRIAL_DAYS.pro,
  },
  {
    id: "business",
    name: "Business",
    priceCopMonthly: 249_000,
    priceCopYearly: 2_739_000,
    modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
    maxAgents: null,
    maxConversationsMo: null,
    aiConversationsMo: null,
    aiMessagesMo: 10_000,
    aiMaxPerConversation: 10,
    isFree: false,
    allowByok: true,
    allowAiPacks: false,
    includedSeats: 2,
    extraSeatPriceCopMonthly: 69_000,
    extraSeatPriceCopYearly: 759_000,
    trialDays: TRIAL_DAYS.business,
  },
];

/** Resolve por id; undefined para cualquier valor fuera del catálogo. */
export function getPlan(id: string): Plan | undefined {
  return isPlanId(id) ? PLANS.find((p) => p.id === id) : undefined;
}
