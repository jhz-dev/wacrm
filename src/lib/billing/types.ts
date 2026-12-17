// ============================================================
// Tipos del dominio de billing (Chatteo Fase 1).
//
// Espejo TypeScript de la migración 061: los enums de Postgres
// (`subscription_status`, `billing_metric`), el seed de `plans`
// y los módulos contratables. La DB sigue siendo la fuente de
// verdad en runtime — este archivo existe para que el compilador
// detecte drift entre el código y el schema.
//
// Módulos (decisión de tiers APROBADA 2026-12-09, D1):
//   crm_ai      — IA conversacional (M1)
//   collections — cobranza BYOA: links de pago, recordatorios (M4)
//   scheduling  — agendas/citas (M5, Fase 2; el id viaja desde ya
//                 para no reescribir arrays — R4)
//   dian        — facturación electrónica DIAN (M2, Fase 2)
//   parser      — parser de documentos (M3, Fase 2)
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
  return typeof value === "string" && (MODULE_IDS as readonly string[]).includes(value);
}

/** Planes del catálogo — `plans.id` (061/106). */
export const PLAN_IDS = ["free", "starter", "pro", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/** Ciclo de facturación persistido por suscripción/sesión/factura (111). */
export const BILLING_INTERVALS = ["monthly", "yearly"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export function isBillingInterval(value: unknown): value is BillingInterval {
  return (
    typeof value === "string" &&
    (BILLING_INTERVALS as readonly string[]).includes(value)
  );
}

/** Normaliza cualquier valor desconocido/legacy a 'monthly'. */
export function normalizeBillingInterval(value: unknown): BillingInterval {
  return isBillingInterval(value) ? value : "monthly";
}

/** `subscription_status` (061). */
export const SUBSCRIPTION_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "canceled",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** `billing_metric` (061) — incluye `appointments` por forward-compat (R4). */
export const BILLING_METRICS = [
  "conversations",
  "ai_messages",
  "payment_links",
  "invoices_dian",
  "appointments",
] as const;
export type BillingMetric = (typeof BILLING_METRICS)[number];

/** Estados que cuentan como "suscripción viva" (índice único parcial de 061). */
export const LIVE_SUBSCRIPTION_STATUSES = [
  "trialing",
  "active",
  "past_due",
] as const satisfies readonly SubscriptionStatus[];

/** D9: política de dunning — intento inicial (día 0 = vencimiento) +
 *  reintentos días 1/3/5. Compartida por el cron de renovaciones y por
 *  el tope de reintentos manuales del checkout (fix L4): el mismo ciclo
 *  de cobro no puede intentar más de MAX_CHARGE_ATTEMPTS veces. Viven
 *  en types (no en renewals) porque checkout las reusa y renewals ya
 *  depende de checkout — así no se crea un ciclo de imports. */
export const DUNNING_OFFSET_DAYS = [0, 1, 3, 5] as const;
export const MAX_CHARGE_ATTEMPTS = DUNNING_OFFSET_DAYS.length;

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

/** Suscripción viva de una cuenta, con su plan resuelto. */
export interface BillingSubscription {
  id: string;
  accountId: string;
  planId: PlanId;
  status: SubscriptionStatus;
  /** ISO string; null si la fila no trae trial (no ocurre en la práctica). */
  trialEndsAt: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  /** Ciclo de facturación vigente (mensual/anual; 111). */
  billingInterval: BillingInterval;
  /** Total de asientos asignados (Business híbrido; 107). En planes
   *  fijos el cupo efectivo sigue siendo `plan.maxAgents`. */
  seats: number;
  /** Downgrade programado (107): plan destino y fecha de aplicación. */
  pendingPlanId: PlanId | null;
  pendingPlanAt: string | null;
  /** Multi-gateway desde el día 1 (061): 'wompi' por defecto. */
  paymentProvider: string;
  /** Plan resuelto desde la tabla `plans`; null si el id colgara. */
  plan: Plan | null;
}

/** Contador mensual de `usage_counters`. */
export interface UsageCounter {
  metric: BillingMetric;
  used: number;
}
