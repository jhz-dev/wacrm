// ============================================================
// PATCH /api/billing/seats
//
// Admin+ cambia los asientos del plan Business híbrido (RPC
// `set_business_seats`, 107). Reglas v1 sin prorrateo:
//   - aumentar aplica al instante y se cobra completo en la próxima
//     renovación;
//   - reducir aplica al instante, sin reembolso, solo si seats >=
//     ocupación actual (miembros + invitaciones pendientes);
//   - durante un trial vigente el cambio es gratis.
// ============================================================

import { NextResponse } from "next/server";
import type { PostgrestError } from "@supabase/supabase-js";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { MAX_SEATS } from "@/lib/billing/seats";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Api");

function detailNumber(details: unknown, key: string): number | null {
  if (typeof details !== "string" || !details) return null;
  try {
    const parsed = JSON.parse(details) as Record<string, unknown>;
    const raw = parsed[key];
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function rpcErrorToResponse(err: PostgrestError): NextResponse {
  if (err.code === "42501") {
    return NextResponse.json(
      { error: t("billing.seats.forbidden") },
      { status: 403 },
    );
  }
  if (err.code === "22023") {
    return NextResponse.json(
      { error: t("billing.seats.invalid") },
      { status: 400 },
    );
  }
  if (err.code === "P0001") {
    if (err.message.includes("not_per_seat_plan")) {
      return NextResponse.json(
        { error: t("billing.seats.notBusiness") },
        { status: 400 },
      );
    }
    if (err.message.includes("seats_below_included")) {
      const included = detailNumber(err.details, "included") ?? 2;
      return NextResponse.json(
        { error: t("billing.seats.belowIncluded", { included }) },
        { status: 400 },
      );
    }
    if (err.message.includes("seats_below_usage")) {
      const used = detailNumber(err.details, "used") ?? 0;
      return NextResponse.json(
        { error: t("billing.seats.belowUsage", { used }) },
        { status: 400 },
      );
    }
    if (err.message.includes("seat_change_not_allowed")) {
      return NextResponse.json(
        { error: t("billing.seats.notAllowed") },
        { status: 409 },
      );
    }
    if (err.message.includes("invalid_seats")) {
      return NextResponse.json(
        { error: t("billing.seats.invalid") },
        { status: 400 },
      );
    }
  }
  console.error("[PATCH /api/billing/seats] unexpected RPC error:", err);
  return NextResponse.json(
    { error: t("billing.seats.updateFailed") },
    { status: 500 },
  );
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const limit = checkRateLimit(
      `billing-seats:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as
      | { seats?: unknown }
      | null;
    const seats = body?.seats;
    if (
      typeof seats !== "number" ||
      !Number.isInteger(seats) ||
      seats < 1 ||
      seats > MAX_SEATS
    ) {
      return NextResponse.json(
        { error: t("billing.seats.invalid") },
        { status: 400 },
      );
    }

    const { data, error } = await ctx.supabase.rpc("set_business_seats", {
      p_seats: seats,
    });
    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({
      ok: true,
      seats: typeof data === "number" ? data : seats,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
