// ============================================================
// /api/wompi/payment-links — cobranza BYOA (M4/E3B).
//
//   POST — delega en `createCollectionLink` (src/lib/collections/
//          payment-links.ts, T4.4): el core compartido con la tool
//          de IA `create_payment_link`. La ruta conserva el parsing
//          del body HTTP, la pre-validación 400 (mensajes i18n
//          específicos por campo), los gates de sesión/módulo/rol y
//          el mapeo status → respuesta. El core hace: replay
//          idempotente, claves BYOA de 065 vía getWompiSecrets,
//          tenancy, createPaymentLink, ledger `payment_links` y el
//          envío al chat con `sendMessageToConversation` (sendToChat
//          explícito — si el contacto no tiene conversación o el
//          envío falla, el link IGUAL se devuelve con sent:false).
//
//   GET  — lista los links de la cuenta (paginación simple
//          limit/offset; member-read, como billing_invoices).
//
// Tenancy (doble cinturón, patrón /api/whatsapp/send): filtro
// explícito por account_id del contexto + RLS del cliente SSR.
// contact/deal/conversation ajenos → 404 (no revelamos existencia).
//
// Reglas duras: monto SIEMPRE entero positivo en centavos COP
// (validado ANTES de tocar Wompi — el 422 por doble ×100 es el
// error clásico de esta API) y sku interno derivado del id local
// (≤36 chars, tope de Wompi) para reconciliación webhook.
//
// Escritura admin-only: espejo de la RLS de `payment_links` (065),
// fallando en claro (403) antes que con un error críptico de RLS.
//
// Ciclo de vida local (migración 105): los links nacen con
// `expires_at` (30 días por defecto, también enviado a Wompi) y pueden
// cancelarse localmente vía POST /api/wompi/payment-links/[id]/cancel.
// Estados app-managed: open | paid | expired | cancelled. GET aplica
// expiración perezosa antes de responder.
// ============================================================

import { NextResponse } from "next/server";

import { ForbiddenError, toErrorResponse, type AccountContext } from "@/lib/auth/account";
import { hasMinRole } from "@/lib/auth/roles";
import { requireModule } from "@/lib/billing/require-module";
import {
  expireOverduePaymentLinks,
  getEffectivePaymentLinkStatus,
  type PaymentLinkLifecycleRow,
} from "@/lib/collections/lifecycle";
import {
  buildLinkSku,
  createCollectionLink,
  MAX_AMOUNT_CENTS,
  parseAmountCents,
  type CollectionLinkFailure,
} from "@/lib/collections/payment-links";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Collections.api");
const tAuth = getT("LibErrors.auth");

export const LINKS_PAGE_SIZE = 20;
export const LINKS_PAGE_SIZE_MAX = 100;

// Re-exportes: los tests (y cualquier consumer histórico) los importan
// de la ruta; la implementación vive en el core compartido.
export { buildLinkSku, MAX_AMOUNT_CENTS, parseAmountCents };

/** Mapeo status del core → {HTTP, copy i18n}. Los códigos de fallo son
 *  exhaustivos: si el core agrega un status nuevo, TS obliga a mapearlo. */
const FAILURE_RESPONSES: Record<
  CollectionLinkFailure["status"],
  { httpStatus: number; message: string }
> = {
  invalid_amount: { httpStatus: 400, message: t("invalidAmount") },
  amount_too_large: { httpStatus: 400, message: t("amountTooLarge") },
  invalid_name: { httpStatus: 400, message: t("invalidName") },
  invalid_request_id: { httpStatus: 400, message: t("invalidBody") },
  not_configured: { httpStatus: 409, message: t("notConfigured") },
  contact_not_found: { httpStatus: 404, message: t("contactNotFound") },
  deal_not_found: { httpStatus: 404, message: t("dealNotFound") },
  appointment_not_found: { httpStatus: 404, message: t("appointmentNotFound") },
  conversation_not_found: { httpStatus: 404, message: t("conversationNotFound") },
  gateway_error: { httpStatus: 502, message: t("gatewayError") },
  save_failed: { httpStatus: 500, message: t("saveFailed") },
};

export async function POST(request: Request) {
  try {
    const ctx: AccountContext = await requireModule("collections");
    // La RLS de payment_links (065) exige admin para insertar; lo
    // reflejamos acá con un 403 claro en vez de dejar que RLS falle.
    if (!hasMinRole(ctx.role, "admin")) {
      throw new ForbiddenError(
        tAuth("requiresRole", { min: tAuth("roleNames.admin") }),
      );
    }

    // Ruta de dinero (T6.2): mutación admin presupuestada — cada POST
    // crea un cobro real en la cuenta Wompi del cliente; un script en
    // loop debe acotarse ANTES de tocar el gateway.
    const rateLimit = checkRateLimit(
      `wompi-payment-links:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: t("invalidBody") }, { status: 400 });
    }

    const contactId =
      typeof body.contactId === "string" ? body.contactId.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const dealId =
      typeof body.dealId === "string" && body.dealId.trim()
        ? body.dealId.trim()
        : null;
    const conversationId =
      typeof body.conversationId === "string" && body.conversationId.trim()
        ? body.conversationId.trim()
        : null;
    const requestId =
      typeof body.requestId === "string" && body.requestId.trim()
        ? body.requestId.trim()
        : null;
    const amountCents = parseAmountCents(body.amountCents);

    // Pre-validación HTTP: mensajes 400 específicos por campo ANTES de
    // entrar al core (el core revalida de forma defensiva para los otros
    // callers — la tool de IA no tiene ruta que la preceda).
    if (!contactId) {
      return NextResponse.json({ error: t("invalidBody") }, { status: 400 });
    }
    if (amountCents === null) {
      return NextResponse.json({ error: t("invalidAmount") }, { status: 400 });
    }
    if (amountCents > MAX_AMOUNT_CENTS) {
      return NextResponse.json({ error: t("amountTooLarge") }, { status: 400 });
    }
    if (!name) {
      return NextResponse.json({ error: t("invalidName") }, { status: 400 });
    }
    if (requestId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) {
      return NextResponse.json({ error: t("invalidBody") }, { status: 400 });
    }

    const result = await createCollectionLink({
      db: ctx.supabase,
      accountId: ctx.accountId,
      contactId,
      dealId,
      conversationId,
      amountCents,
      name,
      requestId,
      // La ruta SIEMPRE intenta entregar el link al chat (comportamiento
      // histórico): sin conversación resuelta el core devuelve sent:false.
      sendToChat: true,
      senderUserId: ctx.userId,
    });

    if (result.status === "created" || result.status === "replayed") {
      return NextResponse.json(
        {
          id: result.id,
          url: result.url,
          gatewayLinkId: result.gatewayLinkId,
          sent: result.sent,
          expiresAt: result.expiresAt ?? null,
          status: "open",
        },
        // 201 creación nueva; 200 replay idempotente (request_id, 067).
        { status: result.status === "created" ? 201 : 200 },
      );
    }

    const failure = FAILURE_RESPONSES[result.status];
    return NextResponse.json({ error: failure.message }, { status: failure.httpStatus });
  } catch (err) {
    console.error("[POST /api/wompi/payment-links] error:", err);
    return toErrorResponse(err);
  }
}

export async function GET(request: Request) {
  try {
    const ctx = await requireModule("collections");

    // Ruta de dinero (T6.2): lectura presupuestada por usuario.
    const rateLimit = checkRateLimit(
      `wompi-payment-links-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const params = new URL(request.url).searchParams;
    const limit = Math.min(
      Math.max(Number.parseInt(params.get("limit") ?? "", 10) || LINKS_PAGE_SIZE, 1),
      LINKS_PAGE_SIZE_MAX,
    );
    const offset = Math.max(
      Number.parseInt(params.get("offset") ?? "", 10) || 0,
      0,
    );

    // Paginación simple limit/offset con fetch de limit+1 para saber
    // si hay página siguiente sin un COUNT extra.
    const { data, error } = await ctx.supabase
      .from("payment_links")
      .select(
        "id, contact_id, deal_id, gateway_link_id, name, amount_cents, currency, status, paid_at, sent_at, expires_at, cancelled_at, created_at",
      )
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit);

    if (error) {
      console.error("[GET /api/wompi/payment-links] fetch error:", error);
      return NextResponse.json({ error: t("loadFailed") }, { status: 500 });
    }

    const now = new Date();
    const pageRows = (data ?? []) as Array<Record<string, unknown>>;
    const hasMore = pageRows.length > limit;
    const rows = hasMore ? pageRows.slice(0, limit) : pageRows;
    // Expiración perezosa: marca open vencidos y reporta estado efectivo
    // aunque el update no haya podido aplicarse (p. ej. viewer).
    await expireOverduePaymentLinks(
      ctx.supabase,
      ctx.accountId,
      rows as PaymentLinkLifecycleRow[],
      now,
    );
    const links = rows.map((row) => ({
      ...row,
      status: getEffectivePaymentLinkStatus(
        row as PaymentLinkLifecycleRow,
        now,
      ),
    }));
    return NextResponse.json({
      links,
      limit,
      offset,
      hasMore,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
