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
}

interface PlanRow {
  id: string;
  name: string;
  price_cop_monthly: number;
  price_cop_yearly: number | null;
  modules: string[];
  max_agents: number | null;
  max_conversations_mo: number | null;
  ai_conversations_mo: number | null;
  ai_messages_mo: number | null;
  ai_max_per_conversation: number | null;
}

function toPlan(row: PlanRow): Plan {
  return {
    id: isPlanId(row.id) ? row.id : "starter",
    name: row.name,
    priceCopMonthly: row.price_cop_monthly,
    priceCopYearly: row.price_cop_yearly,
    modules: row.modules.filter(isModuleId),
    maxAgents: row.max_agents,
    maxConversationsMo: row.max_conversations_mo,
    aiConversationsMo: row.ai_conversations_mo ?? null,
    aiMessagesMo: row.ai_messages_mo ?? null,
    aiMaxPerConversation: row.ai_max_per_conversation ?? null,
    trialDays: TRIAL_DAYS[isPlanId(row.id) ? row.id : "starter"],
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
        "id, account_id, plan_id, status, trial_ends_at, current_period_start, current_period_end, cancel_at_period_end, payment_provider",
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
        "id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, ai_conversations_mo, ai_messages_mo, ai_max_per_conversation",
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
 * Abre el trial por tier (RPC `start_trial`, 061): 15 días Starter,
 * 20 días Pro/Business. El índice único parcial rechaza un segundo
 * trial vivo — acá el error SE PROPAGA: quien la llama (signup,
 * runbook de soporte) necesita saber que no se abrió.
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
