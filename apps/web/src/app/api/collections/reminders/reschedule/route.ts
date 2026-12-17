// ============================================================
// /api/collections/reminders/reschedule — re-programación de
// recordatorios de cobranza cuando cambia la fecha del deal.
//
// El cliente (deal-form.tsx) actualiza deals.expected_close_date
// directo bajo RLS, pero automation_pending_executions es service-role
// only: esta ruta es el puente server-side, igual que /cancel.
//
// Auth: agent+ (write action sobre envíos programados; espejo de
// /api/automations/engine y /api/collections/reminders/cancel).
// Tenancy: accountId del contexto de sesión, nunca del body.
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { rescheduleCollectionRemindersForDeal } from "@/lib/collections/reminders";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("agent");
    const body = await request.json().catch(() => null);
    const dealId = typeof body?.dealId === "string" ? body.dealId.trim() : "";
    if (!dealId) {
      return NextResponse.json({ error: "dealId required" }, { status: 400 });
    }

    const result = await rescheduleCollectionRemindersForDeal({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      dealId,
    });

    return NextResponse.json({
      ok: result.failed !== true,
      ...result,
      scheduled: result.scheduled.map((s) => ({
        kind: s.kind,
        runAt: s.runAt.toISOString(),
        automationId: s.automationId,
        pendingId: s.pendingId,
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
