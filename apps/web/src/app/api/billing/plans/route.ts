// ============================================================
// /api/billing/plans
//
//   GET — catálogo de planes ACTIVOS (is_active), ordenado.
//
// Autenticado pero sin mínimo de rol: cualquier miembro puede ver
// los precios (la página de billing y el signup los consumen). La
// lectura va por el cliente SSR — la política `plans_read_active`
// (061) ya restringe a planes activos, y el filtro `.eq('is_active')`
// lo replica del lado app para que la respuesta sea explícita.
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Api");

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    // Ruta de dinero (T6.2): lectura presupuestada por usuario — un
    // script desbocado no puede martillar el catálogo sin cota.
    const limit = checkRateLimit(
      `billing-plans:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase
      .from("plans")
      .select(
        "id, name, price_cop_monthly, price_cop_yearly, modules, max_agents, max_conversations_mo, ai_conversations_mo, ai_messages_mo, ai_max_per_conversation, is_free, allow_byok, allow_ai_packs, trial_days, included_seats, extra_seat_price_cop_monthly, extra_seat_price_cop_yearly, sort_order",
      )
      .eq("is_active", true)
      .order("sort_order");

    if (error) {
      console.error("[GET /api/billing/plans] fetch error:", error);
      return NextResponse.json(
        { error: t("billing.loadFailed") },
        { status: 500 },
      );
    }

    return NextResponse.json({ plans: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
