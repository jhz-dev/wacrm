// ============================================================
// /api/billing/addons — catálogo de paquetes one-time de IA +
// packs vigentes de la cuenta + elegibilidad de compra.
//
// Admin+ (decisión comercial). Lectura de dinero presupuestada con
// billingRead. El flag ai_addon_packs_enabled apaga la venta
// (`enabled: false`) sin afectar los packs ya pagados.
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getAddonsStatus } from "@/lib/billing/addons";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

export async function GET() {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `billing-addons:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const status = await getAddonsStatus(supabaseAdmin(), ctx.accountId);
    return NextResponse.json(status);
  } catch (err) {
    return toErrorResponse(err);
  }
}
