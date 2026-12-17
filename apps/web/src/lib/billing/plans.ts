// ============================================================
// Catálogo de planes — reexport desde @chatteo/billing-catalog.
//
// La DB es la fuente de verdad en runtime (las rutas API leen la
// tabla `plans`). El catálogo compartido vive en `libs/billing-catalog`
// y `plans.test.ts` sigue validando su paridad con las migraciones
// 106/111.
// ============================================================

export {
  PLANS,
  TRIAL_DAYS,
  getPlan,
} from "@chatteo/billing-catalog";
export type { Plan, PlanId } from "@chatteo/billing-catalog";
