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
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getCurrentSubscription } from "@/lib/billing/subscription";
import { currentPeriodKey, getMonthlyUsage } from "@/lib/billing/usage";

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const [sub, counters] = await Promise.all([
      getCurrentSubscription(ctx.accountId),
      getMonthlyUsage(supabaseAdmin(), ctx.accountId),
    ]);

    return NextResponse.json({
      period: currentPeriodKey(),
      counters,
      plan_id: sub?.planId ?? null,
      limits: {
        max_agents: sub?.plan?.maxAgents ?? null,
        max_conversations_mo: sub?.plan?.maxConversationsMo ?? null,
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
