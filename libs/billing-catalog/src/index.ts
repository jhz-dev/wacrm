// ============================================================
// Catálogo de planes compartido entre apps/web y apps/landing.
//
// La DB es la fuente de verdad en runtime (las rutas API leen la
// tabla `plans`); este catálogo es el espejo TypeScript del seed
// de la migración 106/111 para signup, validaciones y fallback de
// la landing. Los tests de ambos apps comparan estos valores contra
// las migraciones para detectar drift en CI.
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
// ============================================================

/** Módulos contratables — enum TEXT[] de `plans.modules` (061). */
export const MODULE_IDS = [
  "crm_ai",
  "collections",
  "scheduling",
  "dian",
  "parser",
  "broadcasts",
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export function isModuleId(value: unknown): value is ModuleId {
  return (
    typeof value === "string" &&
    (MODULE_IDS as readonly string[]).includes(value)
  );
}

/** Planes del catálogo — `plans.id` (061/106). */
export const PLAN_IDS = ["free", "starter", "pro", "business"] as const;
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
  /** Campañas de difusión lanzadas por mes UTC. NULL = ilimitado
   *  (Business). Free/Starter = 0 porque no tienen el módulo. */
  maxBroadcastsMo: number | null;
  /** Conversaciones distintas con IA por mes. NULL = ilimitado (Business). */
  aiConversationsMo: number | null;
  /** Respuestas salientes del bot por mes. NULL en Starter/Pro (el tope se
   *  deriva de conversaciones × respuestas por conversación); Business =
   *  10000 fair-use interno. */
  aiMessagesMo: number | null;
  /** Tope de respuestas del bot por conversación (default por plan; Business
   *  puede sobrescribirlo por cuenta 1..50). */
  aiMaxPerConversation: number | null;
  /** Free: suscripción activa rodante sin trial ni cobro (106). */
  isFree: boolean;
  /** BYOK (clave propia) permitido solo en Business (106). */
  allowByok: boolean;
  /** Packs IA one-time comprables (Starter/Pro; 106). */
  allowAiPacks: boolean;
  /** Asientos incluidos en el precio base (Business híbrido = 2). */
  includedSeats: number;
  /** Precio mensual/anual del asiento extra (NULL = no se venden asientos). */
  extraSeatPriceCopMonthly: number | null;
  extraSeatPriceCopYearly: number | null;
  /** 0 Free, 15 Starter, 20 Pro/Business. */
  trialDays: number;
}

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
    maxBroadcastsMo: 0,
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
    maxBroadcastsMo: 0,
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
    modules: ["crm_ai", "collections", "scheduling", "broadcasts"],
    maxAgents: 5,
    maxConversationsMo: 500,
    maxBroadcastsMo: 20,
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
    modules: [
      "crm_ai",
      "collections",
      "scheduling",
      "dian",
      "parser",
      "broadcasts",
    ],
    maxAgents: null,
    maxConversationsMo: null,
    maxBroadcastsMo: null,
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
