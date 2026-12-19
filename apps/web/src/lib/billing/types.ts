// ============================================================
// Tipos del dominio de billing (Chatteo Fase 1).
//
// Espejo TypeScript de la migración 061: los enums de Postgres
// (`subscription_status`, `billing_metric`) y los módulos contratables.
// El catálogo de planes y los tipos compartidos con la landing viven
// en `@chatteo/billing-catalog`; este archivo los reexporta para que
// los imports existentes (`@/lib/billing/types`) no cambien.
// ============================================================

import type { Plan, PlanId } from "@chatteo/billing-catalog";

export {
  MODULE_IDS,
  PLAN_IDS,
  isModuleId,
  isPlanId,
} from "@chatteo/billing-catalog";
export type { ModuleId, Plan, PlanId } from "@chatteo/billing-catalog";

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
  "broadcasts",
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
