// ============================================================
// Tipos del catálogo de planes — subconjunto del src/lib/billing/
// types.ts del app (solo lo que la landing necesita: ids de plan y
// de módulo + la fila `Plan` en clave de dominio).
//
// Espejo TypeScript de la migración 061. La paridad del catálogo
// con el seed la garantiza plans.test.ts EN EL APP; en la landing
// los números quedan fijados por lib/billing/plans.test.ts para
// que cualquier drift manual falle acá también.
// ============================================================

/** Módulos contratables — enum TEXT[] de `plans.modules` (061). */
export const MODULE_IDS = [
  "crm_ai",
  "collections",
  "scheduling",
  "dian",
  "parser",
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export function isModuleId(value: unknown): value is ModuleId {
  return (
    typeof value === "string" &&
    (MODULE_IDS as readonly string[]).includes(value)
  );
}

/** Planes del catálogo — `plans.id` (061). */
export const PLAN_IDS = ["starter", "pro", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export function isPlanId(value: unknown): value is PlanId {
  return (
    typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value)
  );
}

/** Fila de `plans` en clave de dominio (camelCase). */
export interface Plan {
  id: PlanId;
  name: string;
  /** Pesos colombianos. Wompi `amount_in_cents` = precio × 100. */
  priceCopMonthly: number;
  priceCopYearly: number | null;
  modules: ModuleId[];
  /** NULL = sin límite. */
  maxAgents: number | null;
  /** NULL = sin límite. */
  maxConversationsMo: number | null;
  /** D3: 15 días Starter, 20 días Pro/Business. */
  trialDays: number;
}
