// ============================================================
// /api/billing/invoices
//
//   GET — historial de facturas DE NUESTRA SUSCRIPCIÓN (tabla
//   `billing_invoices`; no confundir con la factura electrónica
//   DIAN del cliente final, que es el módulo M2 de Fase 2).
//
// Cualquier miembro puede leerlo (RLS member-read de 061). Doble
// cinturón de tenancy: el filtro explícito por la cuenta del
// contexto acá + la RLS sobre el cliente SSR. Sin `limit` la
// respuesta crecería para siempre; 50 facturas ≈ 4 años de
// historial mensual, suficiente para la página de billing.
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

const PAGE_SIZE = 50;

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    // Ruta de dinero (T6.2): lectura presupuestada por usuario.
    const limit = checkRateLimit(
      `billing-invoices:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await ctx.supabase
      .from("billing_invoices")
      .select(
        "id, number, amount_cop, status, billing_interval, period_start, period_end, due_date, paid_at, created_at",
      )
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: false })
      .limit(PAGE_SIZE);

    if (error) {
      console.error("[GET /api/billing/invoices] fetch error:", error);
      return NextResponse.json(
        { error: t("billing.loadFailed") },
        { status: 500 },
      );
    }

    return NextResponse.json({ invoices: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
