// ============================================================
// Catálogo de planes — espejo TypeScript del seed de 106.
//
// La DB es la fuente de verdad en runtime (las rutas API leen la
// tabla `plans`); este catálogo existe para el código que no tiene
// una sesión a mano — la página de signup (elección de tier),
// validaciones y la futura landing de precios (E5.1).
//
// `plans.test.ts` parsea el seed/UPDATE de la migración 106 y
// compara campo por campo: si alguien toca precios, límites o flags
// en una migración, el test obliga a actualizar este espejo.
//
// Decisiones aprobadas 2026-12-16 (pricing-free-seats 106):
//  - Free: $0, crm_ai, 1 usuario, 50 conv WhatsApp, 5 conv IA,
//    10 resp/conv, sin trial, platform-only, sin packs.
//  - Starter: $90.000/mes · $990.000/año (11×, 1 mes gratis),
//    crm_ai + collections, 2 usuarios, 200 conv WhatsApp,
//    30 conv IA, trial 15 días, packs IA.
//  - Pro: $150.000/mes · $1.650.000/año (11×), crm_ai + collections
//    + scheduling, 5 usuarios, 500 conv WhatsApp, 100 conv IA,
//    trial 20 días, packs IA.
//  - Business: $249.000/mes · $2.739.000/año (11×) híbrido — incluye
//    2 asientos, asiento extra $69.000/mes o $759.000/año (11×), todos
//    los módulos, WhatsApp ilimitado, IA fair-use 10.000 resp/mes,
//    trial 20 días, BYOK permitido, sin packs IA.
//  Los precios anuales vigentes los fija la migración 111.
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
