// ============================================================
// Metering de uso — contadores mensuales por cuenta y métrica.
//
// `incrementUsage` sigue el patrón de `logAiUsage`
// (src/lib/ai/usage.ts): best-effort, NUNCA lanza ni rechaza.
// El conteo es contabilidad, no parte del producto: una falla de
// `usage_counters` no puede tumbar la respuesta de la IA ni el
// 200 que Meta espera del webhook.
//
// La suma real la hace la RPC `increment_usage` (061) — upsert
// atómico (account_id, period, metric), sin read-modify-write.
//
// Nota (migración 093): la métrica `conversations` ya NO se escribe con
// `incrementUsage`. Se cuenta por conversaciones únicas con ≥1 mensaje
// entrante de cliente no-reacción en el mes calendario UTC, y la
// escribe únicamente la RPC `record_inbound_conversation_usage`
// (incluido el recálculo del backfill). `currentPeriodKey()` marca el
// mismo corte UTC (`YYYY-MM-01`) que `date_trunc('month', now())`.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import type { BillingMetric, UsageCounter } from "./types";

/**
 * Clave del período mensual actual: primer día del mes en UTC
 * ('YYYY-MM-01'). Coincide con `date_trunc('month', now())::date`
 * de la RPC — Postgres corre en UTC, así que el corte es UTC.
 */
export function currentPeriodKey(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 7)}-01`;
}

/**
 * Suma `amount` al contador mensual de la métrica. Best-effort:
 * errores y excepciones se loguean y se tragan.
 */
export async function incrementUsage(
  db: SupabaseClient,
  accountId: string,
  metric: BillingMetric,
  amount = 1,
): Promise<void> {
  try {
    const { error } = await db.rpc("increment_usage", {
      target_account_id: accountId,
      target_metric: metric,
      amount,
    });
    if (error) {
      console.error("[billing usage] increment failed:", error);
    }
  } catch (err) {
    console.error("[billing usage] increment threw:", err);
  }
}

/**
 * Contadores del período (por defecto el mes en curso). Ante error
 * devuelve lista vacía — la página de billing muestra ceros antes
 * que un crash.
 */
export async function getMonthlyUsage(
  db: SupabaseClient,
  accountId: string,
  period: string = currentPeriodKey(),
): Promise<UsageCounter[]> {
  try {
    const { data, error } = await db
      .from("usage_counters")
      .select("metric, used")
      .eq("account_id", accountId)
      .eq("period", period)
      .order("metric");
    if (error) {
      console.error("[billing usage] fetch failed:", error);
      return [];
    }
    return (data ?? []).map((row) => ({
      metric: row.metric as BillingMetric,
      used: Number(row.used) || 0,
    }));
  } catch (err) {
    console.error("[billing usage] fetch threw:", err);
    return [];
  }
}
