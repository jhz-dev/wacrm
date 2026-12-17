// ============================================================
// Paquetes one-time de conversaciones IA (migración 094).
//
// Catálogo configurable en DB (`ai_addon_packs`) + ledger de compras
// (`ai_addon_purchases`). Este módulo provee:
//  - elegibilidad de compra (suscripción viva active/trialing vigente
//    con módulo crm_ai y plan con `ai_conversations_mo NOT NULL`);
//  - lectura de packs activos y compras pagadas vigentes (no vencidas);
//  - DB flag kill-switch `ai_addon_packs_enabled` (default true; solo
//    apaga la VENTA, los packs ya pagados siguen honrándose por RPC).
//
// Todas las lecturas van scoped a `accountId` y usan service_role
// (RLS SELECT-only para clientes). Logs sin secretos/PII.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  FLAG_REGISTRY,
  type EvaluationContext,
} from "@chatteo/feature-flags";

import {
  isFeatureEnabled,
  type FeatureFlagChecker,
} from "@/lib/feature-flags/server";

import { currentPeriodKey } from "./usage";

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

export interface RemainingAddonPack {
  purchase_id: string;
  pack_id: string;
  quantity: number;
  remaining: number;
  expires_at: string;
}

export interface AddonRemainingPack extends RemainingAddonPack {
  name: string;
}

export interface AddonsStatus {
  period: string;
  enabled: boolean;
  eligible: boolean;
  reason: AddonEligibilityReason | null;
  packs: AddonPackPayload[];
  remaining: {
    ai_conversations: number;
    packs: AddonRemainingPack[];
  };
}

export interface AddonEligibility {
  eligible: boolean;
  reason: AddonEligibilityReason;
  subscriptionId: string | null;
  planId: string | null;
  planName: string | null;
}

function numberOrZero(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * DB kill-switch de venta. Registry default true: los packs ya pagados
 * siguen consumiéndose aunque la venta esté apagada.
 */
export async function isAiAddonPacksEnabled(
  ctx: EvaluationContext = {},
  deps: { isEnabled?: FeatureFlagChecker } = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker("ai_addon_packs_enabled", ctx)) === true;
  } catch {
    return FLAG_REGISTRY.ai_addon_packs_enabled.defaultEnabled;
  }
}

function ineligible(
  reason: Exclude<AddonEligibilityReason, "ok">,
  extra: Partial<AddonEligibility> = {},
): AddonEligibility {
  return {
    eligible: false,
    reason,
    subscriptionId: null,
    planId: null,
    planName: null,
    ...extra,
  };
}

/**
 * ¿La cuenta puede comprar paquetes? Suscripción live `active` o
 * `trialing` NO vencida + plan con módulo `crm_ai` +
 * `ai_conversations_mo NOT NULL` (Business/unlimited no es elegible).
 */
export async function checkAddonEligibility(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date(),
): Promise<AddonEligibility> {
  try {
    const { data: subRow, error: subErr } = await db
      .from("subscriptions")
      .select("id, plan_id, status, trial_ends_at")
      .eq("account_id", accountId)
      .in("status", ["trialing", "active"])
      .maybeSingle();
    if (subErr) {
      console.error(
        "[addons] eligibility subscription lookup failed:",
        subErr.message,
      );
      return ineligible("no_live_subscription");
    }
    const sub = subRow as {
      id?: unknown;
      plan_id?: unknown;
      status?: unknown;
      trial_ends_at?: unknown;
    } | null;
    if (!sub || typeof sub.id !== "string" || typeof sub.plan_id !== "string") {
      return ineligible("no_live_subscription");
    }
    const status = typeof sub.status === "string" ? sub.status : "";
    if (status !== "active" && status !== "trialing") {
      return ineligible("no_live_subscription");
    }
    if (status === "trialing") {
      const trialEnds =
        typeof sub.trial_ends_at === "string" ? sub.trial_ends_at : null;
      if (!trialEnds || new Date(trialEnds).getTime() <= now.getTime()) {
        return ineligible("no_live_subscription");
      }
    }

    const { data: planRow, error: planErr } = await db
      .from("plans")
      .select("id, name, modules, ai_conversations_mo, allow_ai_packs")
      .eq("id", sub.plan_id)
      .maybeSingle();
    if (planErr) {
      console.error("[addons] eligibility plan lookup failed:", planErr.message);
      return ineligible("no_live_subscription");
    }
    const plan = planRow as {
      id?: unknown;
      name?: unknown;
      modules?: unknown;
      ai_conversations_mo?: unknown;
      allow_ai_packs?: unknown;
    } | null;
    if (!plan || typeof plan.id !== "string") {
      return ineligible("no_live_subscription");
    }
    const modules = Array.isArray(plan.modules)
      ? plan.modules.filter((m): m is string => typeof m === "string")
      : [];
    if (!modules.includes("crm_ai")) {
      return ineligible("no_ai_module", {
        subscriptionId: sub.id,
        planId: plan.id,
        planName: typeof plan.name === "string" ? plan.name : null,
      });
    }
    if (plan.ai_conversations_mo === null || plan.ai_conversations_mo === undefined) {
      return ineligible("business_unlimited", {
        subscriptionId: sub.id,
        planId: plan.id,
        planName: typeof plan.name === "string" ? plan.name : null,
      });
    }
    // Packs IA solo en planes con allow_ai_packs = true (Starter/Pro).
    // Free (y cualquier plan con packs deshabilitados) queda bloqueado.
    if (plan.allow_ai_packs !== true) {
      return ineligible("packs_not_allowed", {
        subscriptionId: sub.id,
        planId: plan.id,
        planName: typeof plan.name === "string" ? plan.name : null,
      });
    }
    return {
      eligible: true,
      reason: "ok",
      subscriptionId: sub.id,
      planId: plan.id,
      planName: typeof plan.name === "string" ? plan.name : null,
    };
  } catch (err) {
    console.error(
      "[addons] eligibility lookup threw:",
      err instanceof Error ? err.message : err,
    );
    return ineligible("no_live_subscription");
  }
}

/**
 * Paid, unexpired packs with remaining balance for `accountId`. Pack
 * validity is a 1-month term from payment (migration 110), not tied to
 * a calendar purchase period: status paid + expires_at > now +
 * remaining > 0, FIFO by expires_at/paid_at/id (same order as
 * `claim_ai_reply_quota`).
 */
export async function listRemainingAddonPacks(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date(),
): Promise<RemainingAddonPack[]> {
  try {
    const { data, error } = await db
      .from("ai_addon_purchases")
      .select("id, pack_id, quantity, remaining, expires_at")
      .eq("account_id", accountId)
      .eq("status", "paid")
      .gt("expires_at", now.toISOString())
      .gt("remaining", 0)
      .order("expires_at", { ascending: true })
      .order("paid_at", { ascending: true })
      .order("id", { ascending: true });
    if (error) {
      console.error(
        "[addons] remaining purchases lookup failed:",
        error.message,
      );
      return [];
    }
    return (Array.isArray(data) ? data : [])
      .filter((row) => row !== null && typeof row === "object")
      .map((row) => {
        const r = row as Record<string, unknown>;
        return {
          purchase_id: String(r.id),
          pack_id: String(r.pack_id),
          quantity: numberOrZero(r.quantity),
          remaining: numberOrZero(r.remaining),
          expires_at: String(r.expires_at),
        };
      });
  } catch (err) {
    console.error(
      "[addons] remaining purchases lookup threw:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

/** Estado completo para GET /api/billing/addons y la card de Facturación. */
export async function getAddonsStatus(
  db: SupabaseClient,
  accountId: string,
  opts: { now?: Date } = {},
): Promise<AddonsStatus> {
  const now = opts.now ?? new Date();
  const period = currentPeriodKey(now);
  const eligibility = await checkAddonEligibility(db, accountId, now);

  let catalogRows: Record<string, unknown>[] = [];
  try {
    const { data, error } = await db
      .from("ai_addon_packs")
      .select(
        "id, name, description, quantity, price_cop, metric, is_active, sort_order",
      )
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true });
    if (error) {
      console.error("[addons] catalog lookup failed:", error.message);
    } else if (Array.isArray(data)) {
      catalogRows = data as Record<string, unknown>[];
    }
  } catch (err) {
    console.error(
      "[addons] catalog lookup threw:",
      err instanceof Error ? err.message : err,
    );
  }

  const names = new Map<string, string>();
  for (const row of catalogRows) {
    if (typeof row.id === "string" && typeof row.name === "string") {
      names.set(row.id, row.name);
    }
  }

  const packs: AddonPackPayload[] = catalogRows
    .filter((row) => row.is_active === true && typeof row.id === "string")
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === "string" ? row.name : String(row.id),
      description: typeof row.description === "string" ? row.description : null,
      quantity: numberOrZero(row.quantity),
      price_cop: numberOrZero(row.price_cop),
      metric: typeof row.metric === "string" ? row.metric : "ai_conversations",
      is_active: true,
    }));

  const remainingPacks = await listRemainingAddonPacks(db, accountId, now);
  const mappedRemaining: AddonRemainingPack[] = remainingPacks.map((pack) => ({
    ...pack,
    name: names.get(pack.pack_id) ?? pack.pack_id,
  }));

  return {
    period,
    enabled: await isAiAddonPacksEnabled({ accountId }),
    eligible: eligibility.eligible,
    reason: eligibility.reason,
    packs,
    remaining: {
      ai_conversations: mappedRemaining.reduce(
        (sum, pack) => sum + pack.remaining,
        0,
      ),
      packs: mappedRemaining,
    },
  };
}
