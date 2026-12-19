// ============================================================
// /api/billing/usage
//
//   GET — contadores del mes en curso + límites del plan.
//
// Respuesta:
//   { period: 'YYYY-MM-01',
//     counters: [{ metric, used }],
//     plan_id: 'starter' | null,
//     limits: { max_agents, max_conversations_mo } }
//
// Sin suscripción (cuenta legacy) → plan_id y límites null: la UI
// muestra los contadores sin barras de progreso. Las lecturas van
// por el service role (núcleo de billing); la RLS SELECT de 061
// respalda el mismo dato si algún cliente lo lee directo.
//
// `period` y los contadores usan el mes calendario UTC (YYYY-MM-01).
// La métrica `conversations` (migración 093) cuenta conversaciones
// únicas con ≥1 inbound de cliente no-reacción en el mes; su límite es
// `limits.max_conversations_mo` (NULL = ilimitado/legacy).
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { seatLimitFor } from "@/lib/billing/seats";
import { getCurrentSubscription } from "@/lib/billing/subscription";
import { currentPeriodKey, getMonthlyUsage } from "@/lib/billing/usage";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    // Ruta de dinero (T6.2): lectura presupuestada por usuario.
    const limit = checkRateLimit(
      `billing-usage:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const [sub, counters] = await Promise.all([
      getCurrentSubscription(ctx.accountId),
      getMonthlyUsage(supabaseAdmin(), ctx.accountId),
    ]);

    return NextResponse.json({
      period: currentPeriodKey(),
      counters,
      plan_id: sub?.planId ?? null,
      billing_interval: sub?.billingInterval ?? null,
      limits: {
        // Cupo efectivo de asientos: max_agents del plan fijo o
        // max(seats, included_seats) en Business híbrido (107).
        max_agents: seatLimitFor(
          sub ? { seats: sub.seats, plan: sub.plan } : null,
        ),
        max_conversations_mo: sub?.plan?.maxConversationsMo ?? null,
        max_broadcasts_mo: sub?.plan?.maxBroadcastsMo ?? null,
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
