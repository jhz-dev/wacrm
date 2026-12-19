// ============================================================
// Payloads de las rutas /api/billing/* consumidos por la página
// /settings/billing. Las rutas devuelven las filas en snake_case
// (convención del repo) salvo `subscription`, que es el objeto de
// dominio camelCase del núcleo (@/lib/billing/subscription).
// ============================================================

import type {
  BillingInterval,
  BillingMetric,
  ModuleId,
  PlanId,
  SubscriptionStatus,
} from "@/lib/billing/types";

export interface SubscriptionPayload {
  id: string;
  accountId: string;
  planId: PlanId;
  status: SubscriptionStatus;
  trialEndsAt: string | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  paymentProvider: string;
  billingInterval?: BillingInterval;
  seats?: number;
  pendingPlanId?: PlanId | null;
  pendingPlanAt?: string | null;
  plan: {
    id: PlanId;
    name: string;
    priceCopMonthly: number;
    priceCopYearly: number | null;
    modules: ModuleId[];
    maxAgents: number | null;
    maxConversationsMo: number | null;
    maxBroadcastsMo?: number | null;
    isFree: boolean;
    allowByok: boolean;
    allowAiPacks: boolean;
    includedSeats: number;
    extraSeatPriceCopMonthly: number | null;
    extraSeatPriceCopYearly: number | null;
    trialDays: number;
  } | null;
}

export interface PlanPayload {
  id: PlanId;
  name: string;
  price_cop_monthly: number;
  price_cop_yearly: number | null;
  modules: ModuleId[];
  max_agents: number | null;
  max_conversations_mo: number | null;
  max_broadcasts_mo?: number | null;
  ai_conversations_mo?: number | null;
  ai_messages_mo?: number | null;
  ai_max_per_conversation?: number | null;
  is_free?: boolean;
  allow_byok?: boolean;
  allow_ai_packs?: boolean;
  trial_days?: number;
  included_seats?: number | null;
  extra_seat_price_cop_monthly?: number | null;
  extra_seat_price_cop_yearly?: number | null;
  sort_order: number;
}

export type InvoiceStatus = "open" | "paid" | "void" | "failed";

export interface InvoicePayload {
  id: string;
  number: string | null;
  amount_cop: number;
  status: InvoiceStatus;
  billing_interval?: BillingInterval;
  period_start: string;
  period_end: string;
  due_date: string;
  paid_at: string | null;
  created_at: string;
}

export interface UsagePayload {
  period: string;
  counters: { metric: BillingMetric; used: number }[];
  plan_id: PlanId | null;
  billing_interval?: BillingInterval | null;
  limits: {
    /** Cupo efectivo de asientos: max_agents del plan fijo o seats
     *  efectivos de Business híbrido (107). NULL = legacy ilimitado. */
    max_agents: number | null;
    max_conversations_mo: number | null;
    /** Límite mensual de difusiones; NULL = ilimitado/legacy. */
    max_broadcasts_mo?: number | null;
  };
}

export type AddonEligibilityReason =
  | "ok"
  | "business_unlimited"
  | "packs_not_allowed"
  | "no_live_subscription"
  | "no_ai_module";

export interface AddonPackPayload {
  id: string;
  name: string;
  description: string | null;
  quantity: number;
  price_cop: number;
  metric: string;
  is_active: boolean;
}

export interface AddonRemainingPackPayload {
  purchase_id: string;
  pack_id: string;
  name: string;
  quantity: number;
  remaining: number;
  expires_at: string;
}

export interface AddonsPayload {
  period: string;
  enabled: boolean;
  eligible: boolean;
  reason: AddonEligibilityReason | null;
  packs: AddonPackPayload[];
  remaining: {
    ai_conversations: number;
    packs: AddonRemainingPackPayload[];
  };
}
