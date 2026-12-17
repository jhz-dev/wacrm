// ============================================================
// /api/billing/addons/checkout — compra one-time de un paquete de
// conversaciones IA con la pasarela de plataforma (Wompi Chatteo).
//
// Admin+ con rate limit adminAction. El email del recibo sale del
// perfil del admin autenticado (server), nunca del body. Precio y
// cantidad se leen de DB dentro de runAddonCheckout.
//
// Mapeo HTTP: approved 200 · pending/three_ds_pending 202 · declined
// 402 · CheckoutError → su status (400/403/404/409/502/503).
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { runAddonCheckout } from "@/lib/billing/addon-checkout";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { CheckoutError } from "@/lib/billing/checkout";
import { getPaymentGateway } from "@/lib/billing/gateway";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import {
  WompiApiError,
  WompiNotConfiguredError,
} from "@/lib/wompi/client";

const t = getT("Billing.checkoutErrors");

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `billing-addons-checkout:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      packId?: unknown;
      cardToken?: unknown;
      purchaseId?: unknown;
      acceptanceToken?: unknown;
      acceptPersonalAuth?: unknown;
    } | null;

    const packId = typeof body?.packId === "string" ? body.packId : undefined;
    const purchaseId =
      typeof body?.purchaseId === "string" ? body.purchaseId : undefined;
    const cardToken =
      typeof body?.cardToken === "string" ? body.cardToken : undefined;
    if (!packId && !purchaseId) {
      return NextResponse.json(
        { error: t("packNotFound") },
        { status: 400 },
      );
    }

    // El recibo va al email del perfil del admin que paga — del server,
    // nunca del body.
    const { data: profile } = await ctx.supabase
      .from("profiles")
      .select("email")
      .eq("user_id", ctx.userId)
      .maybeSingle();
    const customerEmail = (profile as { email?: string | null } | null)?.email;
    if (!customerEmail) {
      return NextResponse.json(
        { error: t("emailMissing") },
        { status: 400 },
      );
    }

    const gateway = getPaymentGateway(); // lanza WompiNotConfiguredError
    const result = await runAddonCheckout({
      db: supabaseAdmin(),
      gateway,
      accountId: ctx.accountId,
      userId: ctx.userId,
      packId,
      customerEmail,
      cardToken,
      purchaseId,
      acceptanceToken:
        typeof body?.acceptanceToken === "string"
          ? body.acceptanceToken
          : "",
      acceptPersonalAuth:
        typeof body?.acceptPersonalAuth === "string"
          ? body.acceptPersonalAuth
          : "",
    });

    switch (result.status) {
      case "approved":
        return NextResponse.json(result, { status: 200 });
      case "pending":
      case "three_ds_pending":
        return NextResponse.json(result, { status: 202 });
      case "declined":
        return NextResponse.json(result, { status: 402 });
    }
  } catch (err) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { status: "error", error: err.message },
        { status: err.status },
      );
    }
    if (err instanceof WompiNotConfiguredError) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    if (err instanceof WompiApiError) {
      console.error("[billing addons checkout] error de pasarela:", err.status);
      return NextResponse.json(
        { status: "error", error: t("gatewayError") },
        { status: 502 },
      );
    }
    return toErrorResponse(err);
  }
}
