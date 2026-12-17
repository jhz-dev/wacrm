// ============================================================
// Cuota mensual de conversaciones (migración 093).
//
// Métrica `conversations`: conversaciones únicas con ≥1 mensaje
// entrante de cliente no-reacción persistido en el mes calendario UTC
// (`date_trunc('month', now())`, `YYYY-MM-01`, mismo corte que
// `usage_counters` / `currentPeriodKey`). El webhook cuenta cada
// inbound persistido tras el chequeo de replay idempotente mediante la
// RPC `record_inbound_conversation_usage`; las reacciones no llegan a
// persistirse como mensaje y no cuentan.
//
// `recordConversationInboundUsage` NUNCA lanza: ante error o excepción
// devuelve `withinQuota: false` (la IA falla cerrada para ese inbound)
// pero el mensaje ya quedó guardado y la bandeja humana sigue igual.
// Logs sin PII: solo ids internos de cuenta/conversación y el mensaje
// de error de la RPC.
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
import { getT } from "@/lib/i18n/translate";
import {
  CONVERSATION_QUOTA_EXCEEDED_CODE,
  type ConversationSendEntitlementPayload,
} from "./conversation-quota-shared";
import { supabaseAdmin } from "./admin-client";
import { LIVE_SUBSCRIPTION_STATUSES } from "./types";
import { currentPeriodKey } from "./usage";

export interface ConversationQuotaUsageResult {
  conversationFound: boolean;
  recorded: boolean;
  period: string;
  used: number;
  quotaLimit: number | null;
  withinQuota: boolean;
  quotaExhausted: boolean;
  newlyExhausted: boolean;
  notified: boolean;
}

function numberOrZero(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function failedUsage(period: string): ConversationQuotaUsageResult {
  return {
    conversationFound: false,
    recorded: false,
    period,
    used: 0,
    quotaLimit: null,
    withinQuota: false,
    quotaExhausted: false,
    newlyExhausted: false,
    notified: false,
  };
}

/**
 * Registra el inbound de cliente persistido contra la cuota mensual de
 * la cuenta. Fail-closed para la IA, best-effort para el webhook:
 * nunca lanza. Normaliza la fila de la RPC (array u objeto).
 */
export async function recordConversationInboundUsage(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<ConversationQuotaUsageResult> {
  const fallbackPeriod = currentPeriodKey();
  try {
    const { data, error } = await db.rpc(
      "record_inbound_conversation_usage",
      {
        p_account_id: accountId,
        p_conversation_id: conversationId,
      },
    );
    if (error) {
      console.error(
        `[conversation quota] record_inbound_conversation_usage failed for account ${accountId} conversation ${conversationId}:`,
        error.message,
      );
      return failedUsage(fallbackPeriod);
    }

    const row = Array.isArray(data)
      ? (data[0] as Record<string, unknown> | undefined)
      : (data as Record<string, unknown> | null);
    if (!row || typeof row !== "object") {
      console.error(
        `[conversation quota] record_inbound_conversation_usage returned no row for account ${accountId} conversation ${conversationId}`,
      );
      return failedUsage(fallbackPeriod);
    }

    return {
      conversationFound: row.conversation_found === true,
      recorded: row.recorded === true,
      period:
        typeof row.period === "string" && row.period
          ? row.period
          : fallbackPeriod,
      used: numberOrZero(row.used),
      quotaLimit: numberOrNull(row.quota_limit),
      withinQuota: row.within_quota === true,
      quotaExhausted: row.quota_exhausted === true,
      newlyExhausted: row.newly_exhausted === true,
      notified: row.notified === true,
    };
  } catch (err) {
    console.error(
      `[conversation quota] record_inbound_conversation_usage threw for account ${accountId} conversation ${conversationId}:`,
      err instanceof Error ? err.message : err,
    );
    return failedUsage(fallbackPeriod);
  }
}

// ============================================================
// Over-limit send gate (change conversation-overlimit-block).
//
// Owner decision (2026-12-16): inbound messages are still received and
// stored; conversations with a `within_quota=true` row for the current
// UTC period keep working normally. New conversations over the limit
// (`within_quota=false`, or no row while the monthly counter is at or
// over the cap) cannot send outbound from Chatteo (inbox, flows,
// automations, API v1, payment links, AI). Only an explicit server-side
// bypass (transactional scheduling, Wompi post-payment confirmation,
// DIAN delivery) or the `conversation_send_enforcement` DB flag switched
// off exempts them.
//
// Plan lookup goes through the service role and distinguishes a DB
// error from a legacy account with no live subscription: error → deny
// fail-closed; no subscription or a plan with `max_conversations_mo IS
// NULL` → unlimited.
// ============================================================

export type ConversationQuotaReason =
  | "within_quota"
  | "unlimited"
  | "legacy"
  | "promoted_capacity"
  | "capacity_available"
  | "over_limit"
  | "bypass"
  | "disabled"
  | "error";

export type ConversationSendEntitlement = ConversationSendEntitlementPayload & {
  reason: ConversationQuotaReason;
};

/** Operational kill switch (DB flag). Registry default ON (fail-safe). */
export async function isConversationSendEnforcementEnabled(
  ctx: EvaluationContext = {},
  deps: { isEnabled?: FeatureFlagChecker } = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker("conversation_send_enforcement", ctx)) === true;
  } catch {
    return FLAG_REGISTRY.conversation_send_enforcement.defaultEnabled;
  }
}

/**
 * Typed gate error. Route `SendMessageError` maps it to HTTP 403 with
 * code `conversation_quota_exceeded`; engines detect it to close the
 * run/step without retrying.
 */
export class ConversationQuotaExceededError extends Error {
  readonly code = CONVERSATION_QUOTA_EXCEEDED_CODE;
  readonly status = 403 as const;
  readonly entitlement: ConversationSendEntitlement | null;

  constructor(
    entitlement: ConversationSendEntitlement | null = null,
    message: string = getT("Api")("send.conversationQuotaExceeded"),
  ) {
    super(message);
    this.name = "ConversationQuotaExceededError";
    this.entitlement = entitlement;
  }
}

type PlanLimitLookup =
  | { ok: true; hasLiveSubscription: boolean; limit: number | null }
  | { ok: false };

async function readLivePlanLimit(
  accountId: string,
): Promise<PlanLimitLookup> {
  const admin = supabaseAdmin();
  const { data: subRow, error: subErr } = await admin
    .from("subscriptions")
    .select("plan_id")
    .eq("account_id", accountId)
    .in("status", [...LIVE_SUBSCRIPTION_STATUSES])
    .maybeSingle();

  if (subErr) {
    console.error(
      `[conversation quota] subscription lookup failed for account ${accountId}:`,
      subErr.message,
    );
    return { ok: false };
  }
  if (!subRow) {
    return { ok: true, hasLiveSubscription: false, limit: null };
  }

  const planId = (subRow as { plan_id?: unknown }).plan_id;
  if (typeof planId !== "string" || !planId) {
    return { ok: true, hasLiveSubscription: true, limit: null };
  }

  const { data: planRow, error: planErr } = await admin
    .from("plans")
    .select("max_conversations_mo")
    .eq("id", planId)
    .maybeSingle();

  if (planErr) {
    console.error(
      `[conversation quota] plan lookup failed for account ${accountId}:`,
      planErr.message,
    );
    return { ok: false };
  }
  if (!planRow) {
    return { ok: true, hasLiveSubscription: true, limit: null };
  }
  const limit = numberOrNull(
    (planRow as { max_conversations_mo?: unknown }).max_conversations_mo,
  );
  return { ok: true, hasLiveSubscription: true, limit };
}

function deniedError(period: string): ConversationSendEntitlement {
  return {
    allowed: false,
    reason: "error",
    period,
    limit: null,
    used: 0,
    withinQuota: false,
  };
}

async function evaluateConversationSendEntitlement(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<ConversationSendEntitlement> {
  const period = currentPeriodKey();
  try {
    const { data: row, error: rowErr } = await db
      .from("conversation_quota_usage")
      .select("within_quota")
      .eq("account_id", accountId)
      .eq("conversation_id", conversationId)
      .eq("period", period)
      .maybeSingle();

    if (rowErr) {
      console.error(
        `[conversation quota] usage lookup failed for account ${accountId} conversation ${conversationId}:`,
        rowErr.message,
      );
      return deniedError(period);
    }

    if (row && typeof row === "object") {
      const withinQuota =
        (row as { within_quota?: unknown }).within_quota === true;
      if (withinQuota) {
        return {
          allowed: true,
          reason: "within_quota",
          period,
          limit: null,
          used: 0,
          withinQuota: true,
        };
      }
      // Row exists but was blocked when it was counted. Evaluate a live
      // upgrade: unlimited plan or free slots (within_count < limit)
      // promote immediately on the read path without writing (the next
      // inbound RPC persists the promotion).
      const plan = await readLivePlanLimit(accountId);
      if (!plan.ok) return deniedError(period);
      if (plan.limit === null) {
        return {
          allowed: true,
          reason: plan.hasLiveSubscription ? "unlimited" : "legacy",
          period,
          limit: null,
          used: 0,
          withinQuota: true,
        };
      }

      const { data: counter, error: counterErr } = await db
        .from("usage_counters")
        .select("used")
        .eq("account_id", accountId)
        .eq("period", period)
        .eq("metric", "conversations")
        .maybeSingle();
      if (counterErr) {
        console.error(
          `[conversation quota] usage counter lookup failed for account ${accountId}:`,
          counterErr.message,
        );
        return deniedError(period);
      }
      const used = numberOrZero(
        (counter as { used?: unknown } | null)?.used,
      );

      const { count, error: countErr } = await db
        .from("conversation_quota_usage")
        .select("conversation_id", { count: "exact", head: true })
        .eq("account_id", accountId)
        .eq("period", period)
        .eq("within_quota", true);
      if (countErr || typeof count !== "number") {
        if (countErr) {
          console.error(
            `[conversation quota] within-quota count failed for account ${accountId}:`,
            countErr.message,
          );
        }
        return deniedError(period);
      }

      if (count < plan.limit) {
        return {
          allowed: true,
          reason: "promoted_capacity",
          period,
          limit: plan.limit,
          used,
          withinQuota: true,
        };
      }
      return {
        allowed: false,
        reason: "over_limit",
        period,
        limit: plan.limit,
        used,
        withinQuota: false,
      };
    }

    // No row for this period (outbound-first, thread from a previous
    // month with no inbound yet, or legacy account).
    const plan = await readLivePlanLimit(accountId);
    if (!plan.ok) return deniedError(period);
    if (plan.limit === null) {
      return {
        allowed: true,
        reason: plan.hasLiveSubscription ? "unlimited" : "legacy",
        period,
        limit: null,
        used: 0,
        withinQuota: true,
      };
    }

    const { data: counter, error: counterErr } = await db
      .from("usage_counters")
      .select("used")
      .eq("account_id", accountId)
      .eq("period", period)
      .eq("metric", "conversations")
      .maybeSingle();
    if (counterErr) {
      console.error(
        `[conversation quota] usage counter lookup failed for account ${accountId}:`,
        counterErr.message,
      );
      return deniedError(period);
    }
    const used = numberOrZero((counter as { used?: unknown } | null)?.used);

    if (used < plan.limit) {
      return {
        allowed: true,
        reason: "capacity_available",
        period,
        limit: plan.limit,
        used,
        withinQuota: true,
      };
    }
    return {
      allowed: false,
      reason: "over_limit",
      period,
      limit: plan.limit,
      used,
      withinQuota: false,
    };
  } catch (err) {
    console.error(
      `[conversation quota] entitlement evaluation threw for account ${accountId} conversation ${conversationId}:`,
      err instanceof Error ? err.message : err,
    );
    return deniedError(period);
  }
}

/**
 * Evaluates whether the account may send outbound in the conversation
 * for the current UTC period. `bypass` is server-side only
 * (transactional allowlist) and is never exposed as an HTTP request
 * field.
 */
export async function getConversationSendEntitlement(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  opts: { bypass?: boolean } = {},
): Promise<ConversationSendEntitlement> {
  const period = currentPeriodKey();
  if (opts.bypass === true) {
    return {
      allowed: true,
      reason: "bypass",
      period,
      limit: null,
      used: 0,
      withinQuota: true,
    };
  }
  if (!(await isConversationSendEnforcementEnabled({ accountId }))) {
    return {
      allowed: true,
      reason: "disabled",
      period,
      limit: null,
      used: 0,
      withinQuota: true,
    };
  }
  return evaluateConversationSendEntitlement(db, accountId, conversationId);
}

/** Throws `ConversationQuotaExceededError` when sending is not allowed. */
export async function assertConversationSendAllowed(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  opts: { bypass?: boolean } = {},
): Promise<ConversationSendEntitlement> {
  const entitlement = await getConversationSendEntitlement(
    db,
    accountId,
    conversationId,
    opts,
  );
  if (!entitlement.allowed) {
    throw new ConversationQuotaExceededError(entitlement);
  }
  return entitlement;
}

/**
 * Whether this conversation can use AI under the current-period
 * conversation quota. Used by the resume endpoint under
 * `ai_quota_enforcement`. Keeps the 093 gate semantics (the manual-send
 * kill switch does not disable it) but shares the upgrade-aware
 * evaluation: a blocked row with an unlimited plan or free capacity is
 * allowed again. On error → false (fail-closed).
 */
export async function canUseAiUnderConversationQuota(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<boolean> {
  const entitlement = await evaluateConversationSendEntitlement(
    db,
    accountId,
    conversationId,
  );
  return entitlement.allowed;
}
