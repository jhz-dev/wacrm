// ============================================================
// GET /api/account/seats
//
// Estado de asientos de la cuenta del caller (cualquier miembro).
// La RPC `account_seat_state` (107) valida membresía y devuelve el
// cupo efectivo (NULL = cuenta legacy sin suscripción viva), la
// ocupación (perfiles + invitaciones pendientes vigentes), los
// asientos contratados y si el plan es Business híbrido.
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

interface SeatStateRow {
  plan_id: string | null;
  plan_name: string | null;
  status: string | null;
  per_seat: boolean | null;
  seats_purchased: number | null;
  seat_limit: number | null;
  members: number | null;
  pending_invitations: number | null;
  seats_used: number | null;
  included_seats: number | null;
  extra_seat_price_cop_monthly: number | null;
  extra_seat_price_cop_yearly: number | null;
  trial_ends_at: string | null;
  pending_plan_id: string | null;
  pending_plan_at: string | null;
  is_free: boolean | null;
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const limit = checkRateLimit(
      `account-seats:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase.rpc("account_seat_state", {
      target_account_id: ctx.accountId,
    });
    if (error) {
      console.error("[GET /api/account/seats] rpc error:", error);
      return NextResponse.json(
        { error: "No se pudo cargar el estado de asientos" },
        { status: 500 },
      );
    }
    const raw = Array.isArray(data) ? data[0] : data;
    const row = (raw ?? null) as SeatStateRow | null;
    if (!row) {
      return NextResponse.json(
        { error: "No se pudo cargar el estado de asientos" },
        { status: 500 },
      );
    }

    return NextResponse.json({
      seatLimit: row.seat_limit ?? null,
      seatsUsed: Number(row.seats_used ?? 0),
      members: Number(row.members ?? 0),
      pendingInvitations: Number(row.pending_invitations ?? 0),
      seatsPurchased: row.seats_purchased ?? null,
      includedSeats: Number(row.included_seats ?? 1),
      planId: row.plan_id ?? null,
      planName: row.plan_name ?? null,
      perSeat: row.per_seat === true,
      status: row.status ?? null,
      trialEndsAt: row.trial_ends_at ?? null,
      extraSeatPriceCopMonthly: row.extra_seat_price_cop_monthly ?? null,
      extraSeatPriceCopYearly: row.extra_seat_price_cop_yearly ?? null,
      pendingPlanId: row.pending_plan_id ?? null,
      pendingPlanAt: row.pending_plan_at ?? null,
      isFree: row.is_free === true,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
