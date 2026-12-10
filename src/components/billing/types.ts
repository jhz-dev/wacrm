// ============================================================
// Payloads de las rutas /api/billing/* consumidos por la página
// /settings/billing. Las rutas devuelven las filas en snake_case
// (convención del repo) salvo `subscription`, que es el objeto de
// dominio camelCase del núcleo (@/lib/billing/subscription).
// ============================================================

import type {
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
  plan: {
    id: PlanId;
    name: string;
    priceCopMonthly: number;
    priceCopYearly: number | null;
    modules: ModuleId[];
    maxAgents: number | null;
    maxConversationsMo: number | null;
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
  sort_order: number;
}

export type InvoiceStatus = "open" | "paid" | "void" | "failed";

export interface InvoicePayload {
  id: string;
  number: string | null;
  amount_cop: number;
  status: InvoiceStatus;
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
  limits: {
    max_agents: number | null;
    max_conversations_mo: number | null;
  };
}
