// ============================================================
// Catálogo de planes del landing — reexport desde
// @chatteo/billing-catalog (fuente compartida con apps/web).
//
// En la landing este catálogo es el FALLBACK de /pricing y de la
// sección de precios de la home cuando Supabase no responde o no hay
// env (ver lib/marketing/pricing.ts): la página pública nunca debe
// verse vacía. Los números NO se cambian acá: la fuente de verdad es
// la tabla `plans`; plans.test.ts fija los valores para que cualquier
// drift falle en CI.
// ============================================================

export {
  PLANS,
  TRIAL_DAYS,
  getPlan,
} from "@chatteo/billing-catalog";
export type { Plan, PlanId } from "@chatteo/billing-catalog";
