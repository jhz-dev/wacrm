// ============================================================
// /api/billing/checkout — primer cobro de la suscripción Chatteo.
//
//   GET  — configuración pública-safe para la página de checkout:
//          baseUrl + llave PÚBLICA (para tokenizar en el browser; la
//          tarjeta nunca toca nuestro server) + contratos de aceptación
//          prefirmados (términos + habeas data, Ley 1581).
//          Sin claves Wompi → { configured: false } (la página muestra
//          el estado honesto en español, no un crash).
//   POST — orquestación del cobro vía runCheckout (lib testeado con
//          gateway + DB falsos). Admin+ como toda decisión comercial.
//
// Mapeo HTTP: approved 200 · pending/three_ds_pending 202 (el ciclo lo
// cierra el webhook) · declined 402 · CheckoutError → su status ·
// pasarela no configurada 503.
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { CheckoutError, runCheckout } from "@/lib/billing/checkout";
import { getPaymentGateway } from "@/lib/billing/gateway";
import { isBillingInterval, type BillingInterval } from "@/lib/billing/types";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import {
  WompiApiError,
  WompiNotConfiguredError,
  wompiConfigFromEnv,
} from "@/lib/wompi/client";

const t = getT("Billing.checkoutErrors");

export async function GET() {
  try {
    const { userId } = await requireRole("admin");

    // Ruta de dinero (T6.2): lectura presupuestada por usuario.
    const limit = checkRateLimit(
      `billing-checkout-read:${userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    let cfg;
    try {
      cfg = wompiConfigFromEnv();
    } catch (err) {
      if (err instanceof WompiNotConfiguredError) {
        return NextResponse.json({ configured: false });
      }
      throw err;
    }

    // Contratos de aceptación prefirmados; si Wompi falla al
    // obtenerlos, la página muestra su estado de error (no 500: la
    // configuración sí existe).
    let acceptance = null;
    try {
      acceptance = await getPaymentGateway().getAcceptance();
    } catch (err) {
      console.error("[billing checkout] contratos de aceptación fallaron:", err);
    }

    return NextResponse.json({
      configured: true,
      baseUrl: cfg.baseUrl,
      publicKey: cfg.publicKey,
      acceptance,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");

    // Ruta de dinero (T6.2): mutación admin presupuestada — acota un
    // script en loop o una sesión comprometida intentando cobros.
    const limit = checkRateLimit(
      `billing-checkout:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      planId?: unknown;
      seats?: unknown;
      interval?: unknown;
      cardToken?: unknown;
      checkoutSessionId?: unknown;
      acceptanceToken?: unknown;
      acceptPersonalAuth?: unknown;
    } | null;

    const planId = typeof body?.planId === "string" ? body.planId : "";
    if (!planId) {
      return NextResponse.json(
        { error: t("planNotFound") },
        { status: 400 },
      );
    }

    let seats: number | undefined;
    if (body?.seats !== undefined && body?.seats !== null) {
      if (
        typeof body.seats !== "number" ||
        !Number.isInteger(body.seats) ||
        body.seats < 1 ||
        body.seats > 100
      ) {
        return NextResponse.json(
          { error: t("invalidSeats") },
          { status: 400 },
        );
      }
      seats = body.seats;
    }

    let interval: BillingInterval | undefined;
    if (body?.interval !== undefined && body?.interval !== null) {
      if (!isBillingInterval(body.interval)) {
        return NextResponse.json(
          { error: t("invalidInterval") },
          { status: 400 },
        );
      }
      interval = body.interval;
    }

    // El recibo va al email del perfil del admin que paga — del server,
    // nunca del body (un cliente no puede facturar a otro email).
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
    const result = await runCheckout({
      db: supabaseAdmin(),
      gateway,
      accountId: ctx.accountId,
      planId,
      customerEmail,
      seats,
      interval,
      cardToken:
        typeof body?.cardToken === "string" ? body.cardToken : undefined,
      // Resume 3DS solo por sesión server-side propia (064, fix C1):
      // un paymentSourceId crudo del body se ignora — jamás llega a
      // runCheckout.
      checkoutSessionId:
        typeof body?.checkoutSessionId === "string"
          ? body.checkoutSessionId
          : undefined,
      acceptanceToken:
        typeof body?.acceptanceToken === "string" ? body.acceptanceToken : "",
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
      console.error("[billing checkout] error de pasarela:", err.status, err.payload);
      return NextResponse.json(
        { status: "error", error: t("gatewayError") },
        { status: 502 },
      );
    }
    return toErrorResponse(err);
  }
}
