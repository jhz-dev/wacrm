// ============================================================
// Catálogo de planes — espejo TypeScript del seed de 061.
//
// La DB es la fuente de verdad en runtime (las rutas API leen la
// tabla `plans`); este catálogo existe para el código que no tiene
// una sesión a mano — la página de signup (elección de tier),
// validaciones y la futura landing de precios (E5.1).
//
// `plans.test.ts` parsea el INSERT del seed de la migración y los
// UPDATE de precios posteriores (096) y compara campo por campo: si
// alguien toca precios o módulos en una migración, el test obliga a
// actualizar este espejo.
//
// Decisiones fijadas (vault "Plan - Build Fase 1", Etapa 0):
//  - D1: starter ya incluye el money loop (crm_ai + collections);
//    pro agrega scheduling; business agrega dian + parser.
//  - D2: precios anuales ≈ 10× el mensual, sujetos a validación
//    de willingness-to-pay.
//  - D3: trial por tier — 15 días Starter, 20 días Pro/Business.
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
    aiConversationsMo: 30,
    aiMessagesMo: null,
    aiMaxPerConversation: 10,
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
    aiConversationsMo: 100,
    aiMessagesMo: null,
    aiMaxPerConversation: 10,
    trialDays: TRIAL_DAYS.pro,
  },
  {
    id: "business",
    name: "Business",
    priceCopMonthly: 249_000,
    priceCopYearly: 2_490_000,
    modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
    maxAgents: null,
    maxConversationsMo: null,
    aiConversationsMo: null,
    aiMessagesMo: 10_000,
    aiMaxPerConversation: 10,
    trialDays: TRIAL_DAYS.business,
  },
];

/** Resolve por id; undefined para cualquier valor fuera del catálogo. */
export function getPlan(id: string): Plan | undefined {
  return isPlanId(id) ? PLANS.find((p) => p.id === id) : undefined;
}
