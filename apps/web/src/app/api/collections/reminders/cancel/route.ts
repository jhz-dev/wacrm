// ============================================================
// /api/collections/reminders/cancel — cancelación de recordatorios
// de cobranza (T3B.5 FIX 2).
//
// La transición manual won/lost vive en el cliente (deal-form.tsx
// escribe deals.status directo bajo RLS), pero
// `automation_pending_executions` es service-role only (006): el
// browser NO puede cancelar los pendings. Esta ruta es el puente —
// el cliente la llama best-effort tras marcar won/lost.
//
// Auth: agent+ (es write action sobre envíos programados; espejo de
// /api/automations/engine). Tenancy: accountId del contexto de sesión,
// nunca del body — cancelCollectionReminders filtra por account_id.
//
// `reason` se permite solo de la lista cerrada CancelReason; cualquier
// otro valor cae al default 'deal_won' (nunca se persiste texto libre
// del cliente en trigger_config).
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  cancelCollectionReminders,
  type CancelReason,
} from "@/lib/collections/reminders";

const REASONS: ReadonlySet<string> = new Set(["deal_won", "deal_lost", "deal_deleted"]);

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("agent");

    const body = await request.json().catch(() => null);
    const dealId = typeof body?.dealId === "string" ? body.dealId.trim() : "";
    if (!dealId) {
      return NextResponse.json({ error: "dealId required" }, { status: 400 });
    }
    const reason: CancelReason = REASONS.has(body?.reason)
      ? (body.reason as CancelReason)
      : "deal_won";

    const result = await cancelCollectionReminders({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      dealId,
      reason,
    });

    return NextResponse.json({ ok: !result.failed, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
