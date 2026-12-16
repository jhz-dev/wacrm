// ============================================================
// POST /api/wompi/payment-links/[id]/cancel — cancelación local de un
// link de cobro BYOA (migración 105).
//
// - Auth: módulo collections + admin (espejo de la RLS de
//   payment_links: los writes son admin-only).
// - Tenancy: id + account_id del contexto de sesión; un id de otra
//   cuenta → 404 (no revelamos existencia).
// - Solo links `open` vigentes pueden cancelarse. paid/cancelled/expired
//   → 409 linkNotOpen. Update condicional status='open' (carrera).
// - Al cancelar el link se cancelan los recordatorios de cobranza del
//   deal asociado (pending executions → expired, automations inactivas)
//   con reason 'link_cancelled' (best-effort, admin client del engine).
// - El webhook de Wompi que reciba un pago tardío sobre este link NO lo
//   marca paid: alerta al owner (payment_link_late_paid) para revisión.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import { ForbiddenError, toErrorResponse, type AccountContext } from "@/lib/auth/account";
import { hasMinRole } from "@/lib/auth/roles";
import { requireModule } from "@/lib/billing/require-module";
import { isUuid } from "@/lib/api/v1/pagination";
import {
  isPaymentLinkExpired,
  type PaymentLinkLifecycleRow,
} from "@/lib/collections/lifecycle";
import { cancelCollectionReminders } from "@/lib/collections/reminders";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Collections.api");
const tAuth = getT("LibErrors.auth");

interface LinkRow extends PaymentLinkLifecycleRow {
  id: string;
  account_id: string;
  deal_id: string | null;
  status: string;
}

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx: AccountContext = await requireModule("collections");
    if (!hasMinRole(ctx.role, "admin")) {
      throw new ForbiddenError(
        tAuth("requiresRole", { min: tAuth("roleNames.admin") }),
      );
    }

    const rateLimit = checkRateLimit(
      `wompi-payment-links-cancel:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("linkNotFound") }, { status: 404 });
    }

    const { data, error } = await ctx.supabase
      .from("payment_links")
      .select("id, account_id, deal_id, status, expires_at, created_at")
      .eq("id", id)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (error) {
      console.error("[POST /api/wompi/payment-links/:id/cancel] lookup error:", error);
      return NextResponse.json({ error: t("loadFailed") }, { status: 500 });
    }
    const row = (data as LinkRow | null) ?? null;
    if (!row) {
      return NextResponse.json({ error: t("linkNotFound") }, { status: 404 });
    }
    const now = new Date();
    if (row.status !== "open" || isPaymentLinkExpired(row, now)) {
      return NextResponse.json({ error: t("linkNotOpen") }, { status: 409 });
    }

    const cancelledAt = now.toISOString();
    const { data: updated, error: updateErr } = await ctx.supabase
      .from("payment_links")
      .update({ status: "cancelled", cancelled_at: cancelledAt })
      .eq("id", id)
      .eq("account_id", ctx.accountId)
      .eq("status", "open")
      .select("id")
      .maybeSingle();
    if (updateErr) {
      console.error("[POST /api/wompi/payment-links/:id/cancel] update error:", updateErr);
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }
    if (!updated) {
      // Otra entrega/acción cambió el estado entre el lookup y el update.
      return NextResponse.json({ error: t("linkNotOpen") }, { status: 409 });
    }

    let remindersCanceled = 0;
    let remindersCanceledFailed = false;
    if (row.deal_id) {
      const cancel = await cancelCollectionReminders({
        db: supabaseAdmin(),
        accountId: ctx.accountId,
        dealId: row.deal_id,
        reason: "link_cancelled",
        now,
      });
      remindersCanceled = cancel.canceledPendings;
      remindersCanceledFailed = cancel.failed === true;
    }

    return NextResponse.json({
      ok: true,
      id,
      status: "cancelled",
      cancelledAt,
      remindersCanceled,
      ...(remindersCanceledFailed ? { remindersFailed: true } : {}),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
