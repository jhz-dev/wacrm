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

import { getCurrentSubscription } from "./subscription";
import { currentPeriodKey, getMonthlyUsage } from "./usage";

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

/**
 * ¿Puede esta conversación usar la IA según la cuota de conversaciones
 * del período actual? Usado por el endpoint de resume bajo
 * `AI_QUOTA_ENFORCEMENT`. Lee la fila período-scoped de la cuenta; si
 * no existe (p.ej. outbound-first sin inbound aún) evalúa el plan vivo
 * y el contador mensual: permitido si el límite es NULL o hay cupo.
 * Ante error → false (fail-closed).
 */
export async function canUseAiUnderConversationQuota(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<boolean> {
  const period = currentPeriodKey();
  try {
    const { data, error } = await db
      .from("conversation_quota_usage")
      .select("within_quota")
      .eq("account_id", accountId)
      .eq("conversation_id", conversationId)
      .eq("period", period)
      .maybeSingle();

    if (error) {
      console.error(
        `[conversation quota] usage lookup failed for account ${accountId} conversation ${conversationId}:`,
        error.message,
      );
      return false;
    }
    if (data && typeof data === "object") {
      return (data as { within_quota?: unknown }).within_quota === true;
    }

    const subscription = await getCurrentSubscription(accountId);
    const limit = subscription?.plan?.maxConversationsMo ?? null;
    if (limit === null) return true;

    const counters = await getMonthlyUsage(db, accountId, period);
    const used =
      counters.find((counter) => counter.metric === "conversations")?.used ??
      0;
    return used < limit;
  } catch (err) {
    console.error(
      `[conversation quota] resume eligibility check threw for account ${accountId} conversation ${conversationId}:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}
