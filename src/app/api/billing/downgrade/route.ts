// ============================================================
// /api/billing/downgrade
//
//   POST   — owner agenda el downgrade a Free al final del
//            período/trial actual (RPC schedule_free_downgrade, 107).
//   DELETE — owner cancela un downgrade programado.
//
// Solo owner: al aplicarse, los demás miembros pierden acceso a la
// cuenta y el owner conserva datos y acceso. El downgrade NO se
// aplica en el momento: el cron de renovaciones lo ejecuta al vencer
// (sin cargo ni past_due) y conserva el acceso hasta esa fecha.
// ============================================================

import { NextResponse } from "next/server";
import type { PostgrestError } from "@supabase/supabase-js";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Api");

function rpcErrorToResponse(err: PostgrestError): NextResponse {
  if (err.code === "42501") {
    return NextResponse.json(
      { error: t("billing.downgrade.forbidden") },
      { status: 403 },
    );
  }
  if (err.code === "22023") {
    return NextResponse.json(
      { error: t("billing.downgrade.failed") },
      { status: 400 },
    );
  }
  if (err.code === "P0001") {
    if (err.message.includes("no_live_subscription")) {
      return NextResponse.json(
        { error: t("billing.downgrade.noSubscription") },
        { status: 400 },
      );
    }
    if (err.message.includes("already_free")) {
      return NextResponse.json(
        { error: t("billing.downgrade.alreadyFree") },
        { status: 400 },
      );
    }
  }
  console.error("[POST /api/billing/downgrade] unexpected RPC error:", err);
  return NextResponse.json(
    { error: t("billing.downgrade.failed") },
    { status: 500 },
  );
}

export async function POST() {
  try {
    const ctx = await requireRole("owner");
    const limit = checkRateLimit(
      `billing-downgrade:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase.rpc("schedule_free_downgrade");
    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({
      ok: true,
      pendingPlanId: "free",
      pendingPlanAt: data ?? null,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE() {
  try {
    const ctx = await requireRole("owner");
    const limit = checkRateLimit(
      `billing-downgrade:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase.rpc(
      "cancel_pending_free_downgrade",
    );
    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true, canceled: data === true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
