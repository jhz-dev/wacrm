// ============================================================
// collections/lifecycle — expiración y ciclo de vida local de links
// de pago BYOA.
//
// El estado local (`payment_links.status`) sigue siendo app-managed
// (TEXT, sin CHECK en DB): open | paid | expired | cancelled. `paid`
// y `cancelled` son terminales; `open` puede pasar a `expired` cuando
// vence `expires_at` (default 30 días desde la creación).
//
// La expiración es perezosa: las rutas que listan links y el scheduler
// de recordatorios revisan `expires_at`; si un link sigue `open` pero
// ya venció, se marca `expired` en DB best-effort y la respuesta usa
// el estado efectivo. Un webhook APPROVED que llega antes del marcado
// sigue conciliando el link como `paid` (la plata entró).
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

/** Política local por defecto: link vigente 30 días desde su creación. */
export const PAYMENT_LINK_TTL_DAYS = 30;
const DAY_MS = 86_400_000;

export interface PaymentLinkLifecycleRow {
  id?: string;
  account_id?: string | null;
  status?: string | null;
  expires_at?: string | null;
  cancelled_at?: string | null;
  created_at?: string | null;
}

/** Vencimiento por defecto: created_at + 30 días (Date válido). */
export function computePaymentLinkExpiry(
  createdAt: Date | string = new Date(),
  ttlDays: number = PAYMENT_LINK_TTL_DAYS,
): Date {
  const created =
    createdAt instanceof Date ? new Date(createdAt.getTime()) : new Date(createdAt);
  const base = Number.isNaN(created.getTime()) ? new Date() : created;
  const days =
    Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : PAYMENT_LINK_TTL_DAYS;
  return new Date(base.getTime() + days * DAY_MS);
}

function expiresAtMs(link: PaymentLinkLifecycleRow): number | null {
  if (!link.expires_at) return null;
  const ms = new Date(link.expires_at).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** ¿El link está vencido según su `expires_at`? (solo aplica a open). */
export function isPaymentLinkExpired(
  link: PaymentLinkLifecycleRow,
  now: Date = new Date(),
): boolean {
  if (link.status !== "open") return false;
  const exp = expiresAtMs(link);
  return exp !== null && exp <= now.getTime();
}

/** Estado efectivo para respuesta/UI (open vencido → expired). */
export function getEffectivePaymentLinkStatus(
  link: PaymentLinkLifecycleRow,
  now: Date = new Date(),
): string {
  const status = link.status ?? "open";
  if (isPaymentLinkExpired(link, now)) return "expired";
  return status;
}

/** ¿Sigue utilizable para cobrar? (open y no vencido). */
export function isPaymentLinkOpen(
  link: PaymentLinkLifecycleRow,
  now: Date = new Date(),
): boolean {
  return !isPaymentLinkExpired(link, now) && link.status === "open";
}

/**
 * Marca como `expired` los links `open` vencidos de un lote ya leído
 * (pertenece a una cuenta y se actualiza con filtros explícitos por
 * id + account_id + status='open'). Best-effort: nunca lanza; un error
 * se loguea y el caller igual reporta el estado efectivo.
 */
export async function expireOverduePaymentLinks(
  db: SupabaseClient,
  accountId: string,
  rows: PaymentLinkLifecycleRow[],
  now: Date = new Date(),
): Promise<number> {
  let expired = 0;
  for (const row of rows) {
    if (!row.id || !isPaymentLinkExpired(row, now)) continue;
    if (row.account_id != null && row.account_id !== accountId) continue;
    try {
      const { error } = await db
        .from("payment_links")
        .update({ status: "expired" })
        .eq("id", row.id)
        .eq("account_id", accountId)
        .eq("status", "open");
      if (error) {
        console.error(
          "[collections lifecycle] expire link update failed:",
          JSON.stringify({
            linkId: row.id,
            accountId,
            code: (error as { code?: string }).code ?? "db_error",
          }),
        );
        continue;
      }
      expired += 1;
    } catch (err) {
      console.error(
        "[collections lifecycle] expire link threw:",
        JSON.stringify({
          linkId: row.id,
          accountId,
          code: err instanceof Error ? err.name : "unknown",
        }),
      );
    }
  }
  return expired;
}
