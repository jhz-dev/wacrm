// ============================================================
// Acceso a la suscripción viva de una cuenta.
//
// Todo pasa por el service role (061: las tablas de billing son
// SELECT-only para clientes; las RPC helper están restringidas a
// `service_role` desde 062). Dos decisiones de robustez:
//
//  - `getCurrentSubscription` falla CERRADO: ante error de DB
//    devuelve null (="sin suscripción viva"). El gating por módulo
//    ya niega por su cuenta vía `hasModule`; la página de billing
//    prefiere mostrar "sin suscripción" antes que tumbar el render.
//  - El plan se resuelve con un point-lookup a `plans`, NUNCA con
//    un embed join de PostgREST — la lección de issue #294
//    (ver comentario en src/lib/auth/account.ts): el schema cache
//    rancio rompe embeds y esto no debe tirar el contexto.
// ============================================================

import { supabaseAdmin } from "./admin-client";
import { TRIAL_DAYS } from "./plans";
import {
  isModuleId,
  isPlanId,
  LIVE_SUBSCRIPTION_STATUSES,
  normalizeBillingInterval,
  type BillingSubscription,
  type ModuleId,
  type Plan,
} from "./types";

interface SubscriptionRow {
  id: string;
  account_id: string;
  plan_id: string;
  status: string;
  trial_ends_at: string | null;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  payment_provider: string;
  seats: number | null;
  billing_interval?: string | null;
  pending_plan_id: string | null;
  pending_plan_at: string | null;
}

interface PlanRow {
  id: string;
  name: string;
  price_cop_monthly: number;
  price_cop_yearly: number | null;
  modules: string[];
  max_agents: number | null;
  max_conversations_mo: number | null;
  max_broadcasts_mo: number | null;
  ai_conversations_mo: number | null;
  ai_messages_mo: number | null;
  ai_max_per_conversation: number | null;
  is_free: boolean | null;
  allow_byok: boolean | null;
  allow_ai_packs: boolean | null;
  trial_days: number | null;
  included_seats: number | null;
  extra_seat_price_cop_monthly: number | null;
  extra_seat_price_cop_yearly: number | null;
}

function toPlan(row: PlanRow): Plan {
  const id = isPlanId(row.id) ? row.id : "starter";
  return {
    id,
    name: row.name,
    priceCopMonthly: row.price_cop_monthly,
    priceCopYearly: row.price_cop_yearly,
    modules: row.modules.filter(isModuleId),
    maxAgents: row.max_agents,
    maxConversationsMo: row.max_conversations_mo,
    maxBroadcastsMo: row.max_broadcasts_mo ?? null,
    aiConversationsMo: row.ai_conversations_mo ?? null,
    aiMessagesMo: row.ai_messages_mo ?? null,
    aiMaxPerConversation: row.ai_max_per_conversation ?? null,
    isFree: row.is_free === true,
    allowByok: row.allow_byok === true,
    allowAiPacks: row.allow_ai_packs === true,
    includedSeats: row.included_seats ?? row.max_agents ?? 1,
    extraSeatPriceCopMonthly: row.extra_seat_price_cop_monthly ?? null,
    extraSeatPriceCopYearly: row.extra_seat_price_cop_yearly ?? null,
    trialDays: row.trial_days ?? TRIAL_DAYS[id],
  };
}

/**
 * La suscripción viva de la cuenta (trialing/active/past_due — el
 * mismo conjunto del índice único parcial de 061), con su plan
 * resuelto. Null cuando no existe o cuando la DB falla (fail-closed).
 */
export async function getCurrentSubscription(
  accountId: string,
): Promise<BillingSubscription | null> {
  const db = supabaseAdmin();
  try {
    const { data: row, error } = await db
      .from("subscriptions")
      .select(
        "id, account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end, cancel_at_period_end, payment_provider, seats, billing_interval, pending_plan_id, pending_plan_at",
      )
      .eq("account_id", accountId)
      .in("status", [...LIVE_SUBSCRIPTION_STATUSES])
      .maybeSingle();

    if (error) {
      console.error("[billing] subscription fetch failed:", error);
      return null;
    }
    if (!row) return null;

    const sub = row as SubscriptionRow;
    const { data: planRow } = await db
      .from("plans")
      .select(
        "id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, max_broadcasts_mo, ai_conversations_mo, ai_messages_mo, ai_max_per_conversation, is_free, allow_byok, allow_ai_packs, trial_days, included_seats, extra_seat_price_cop_monthly, extra_seat_price_cop_yearly",
      )
      .eq("id", sub.plan_id)
      .maybeSingle();

    return {
      id: sub.id,
      accountId: sub.account_id,
      planId: isPlanId(sub.plan_id) ? sub.plan_id : "starter",
      status: sub.status as BillingSubscription["status"],
      trialEndsAt: sub.trial_ends_at,
      currentPeriodStart: sub.current_period_start,
      currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      paymentProvider: sub.payment_provider,
      billingInterval: normalizeBillingInterval(sub.billing_interval),
      seats:
        typeof sub.seats === "number" && sub.seats >= 1 ? sub.seats : 1,
      pendingPlanId: isPlanId(sub.pending_plan_id)
        ? sub.pending_plan_id
        : null,
      pendingPlanAt: sub.pending_plan_at ?? null,
      plan: planRow ? toPlan(planRow as PlanRow) : null,
    };
  } catch (err) {
    console.error("[billing] getCurrentSubscription threw:", err);
    return null;
  }
}

/**
 * ¿La cuenta tiene hoy el módulo contratado? Autoridad: la RPC
 * `account_has_module` (061) — respeta vencimiento de trial en la
 * DB, no duplicamos esa lógica acá. FAIL-CLOSED: cualquier error
 * devuelve false (sin módulo ⇒ el gating niega), nunca lanza.
 */
export async function hasModule(
  accountId: string,
  module: ModuleId,
): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin().rpc("account_has_module", {
      target_account_id: accountId,
      target_module: module,
    });
    if (error) {
      console.error("[billing] account_has_module failed:", error);
      return false;
    }
    return data === true;
  } catch (err) {
    console.error("[billing] account_has_module threw:", err);
    return false;
  }
}

/**
 * ¿El plan vivo de la cuenta permite BYOK? Autoridad: RPC
 * `account_allows_byok` (106) — solo Business, con suscripción viva.
 * FAIL-CLOSED: cualquier error/excepción devuelve false.
 */
export async function allowsByok(accountId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin().rpc("account_allows_byok", {
      target_account_id: accountId,
    });
    if (error) {
      console.error("[billing] account_allows_byok failed:", error);
      return false;
    }
    return data === true;
  } catch (err) {
    console.error("[billing] account_allows_byok threw:", err);
    return false;
  }
}

/**
 * Abre el trial por tier (RPC `start_trial`, 061/106): 15 días Starter,
 * 20 días Pro/Business, o suscripción active rodante para Free. La RPC
 * es idempotente si la cuenta ya tiene una suscripción viva; otros
 * errores SE PROPAGAN (plan inválido, falla de DB).
 */
export async function startTrial(
  accountId: string,
  plan: BillingSubscription["planId"] = "starter",
): Promise<string> {
  const { data, error } = await supabaseAdmin().rpc("start_trial", {
    target_account_id: accountId,
    target_plan: plan,
  });
  if (error) {
    throw new Error(`start_trial failed: ${error.message}`);
  }
  return data as string;
}
