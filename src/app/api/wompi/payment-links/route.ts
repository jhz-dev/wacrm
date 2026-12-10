// ============================================================
// /api/wompi/payment-links — cobranza BYOA (M4/E3B).
//
//   POST — crea un link de pago en la cuenta Wompi DEL CLIENTE
//          (claves BYOA de 065 vía getWompiSecrets, nunca las
//          nuestras), inserta la fila ledger en `payment_links`
//          (status 'open') y reusa el core de envío saliente del
//          composer (`sendMessageToConversation`, el mismo que
//          /api/whatsapp/send) para mandar la URL al chat como
//          TEXTO PLANO. El core exige contexto de conversación +
//          WhatsApp conectado; si el contacto no tiene conversación
//          o el envío falla, el link IGUAL se devuelve (sent:false)
//          — crear el link y entregarlo son dos responsabilidades
//          y un fallo de Meta no debe perder un cobro ya creado.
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
// Decisión pendiente de producto (expiresAt): los links se crean SIN
// expiración — quedan abiertos indefinidamente y no hay cancelación
// local. Cuando producto defina la política de vencimiento, agregar
// `expiresAt` al createPaymentLink y extender el ciclo de vida de
// `status` (open | expired | canceled | paid) con su reconciliación
// por webhook.
// ============================================================

import { NextResponse } from "next/server";

import { ForbiddenError, toErrorResponse, type AccountContext } from "@/lib/auth/account";
import { hasMinRole } from "@/lib/auth/roles";
import { requireModule } from "@/lib/billing/require-module";
import { isUniqueViolation } from "@/lib/contacts/dedupe";
import { getT } from "@/lib/i18n/translate";
import { canonicalUrl } from "@/lib/marketing/seo";
import { getWompiSecrets } from "@/lib/wompi/byoa-config";
import {
  createWompiClient,
  paymentLinkUrl,
  WompiApiError,
} from "@/lib/wompi/client";
import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

const t = getT("Collections.api");
const tAuth = getT("LibErrors.auth");

export const LINKS_PAGE_SIZE = 20;
export const LINKS_PAGE_SIZE_MAX = 100;

/** Tope superior del monto: `payment_links.amount_cents` es INTEGER
 *  (065) y Wompi opera `amount_in_cents` entero — 2^31-1 centavos
 *  (COP 21.474.836,47). Sobre el tope, 400 en claro antes de llegar
 *  al insert (que fallaría por overflow de la columna). */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

/** Prefijo del sku interno: permite reconocer links creados por
 *  partrio en el dashboard de Wompi del cliente. */
const SKU_PREFIX = "PRT-";
/** Wompi: sku de máximo 36 caracteres. */
const SKU_MAX_LENGTH = 36;

/** Formato UUID (v4 típico del panel) para `requestId` — la columna
 *  `request_id` es UUID en DB (067); un valor inválido reventaría el
 *  insert, mejor 400 en claro. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * sku interno con el id local de la fila: clave de correlación
 * legible entre el link de Wompi y nuestro ledger (el webhook de
 * reconciliación usa gateway_link_id; el sku es el respaldo visible).
 * Se genera ANTES del insert para que la llamada a Wompi ya lo lleve.
 *
 * `PRT-` + uuid SIN guiones = 4 + 32 = 36 chars exactos (el tope de
 * Wompi). Truncar el uuid con guiones perdía los últimos 4 chars y
 * dos filas distintas podían compartir sku.
 */
export function buildLinkSku(localId: string): string {
  return `${SKU_PREFIX}${localId.replace(/-/g, "")}`.slice(0, SKU_MAX_LENGTH);
}

/**
 * Centavos COP desde input validado: entero > 0, o string de dígitos
 * que parsea a entero > 0 (los form-data JSON a veces viajan como
 * string). Todo lo demás → null (la ruta responde 400).
 */
export function parseAmountCents(value: unknown): number | null {
  const candidate =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : value;
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) {
    return candidate;
  }
  return null;
}

interface PaymentLinkRow {
  id: string;
}

/**
 * Replay idempotente: si ya existe una fila (account_id, request_id),
 * devuelve la respuesta 200 con ESE link (la URL se rederiva del
 * gateway_link_id persistido; `sent` refleja sent_at). undefined →
 * no hay replay (o el lookup falló y seguimos con la creación, donde
 * el UNIQUE de 067 queda de último cinturón).
 */
async function replayByRequestId(ctx: AccountContext, requestId: string) {
  const { data, error } = await ctx.supabase
    .from("payment_links")
    .select("id, gateway_link_id, sent_at")
    .eq("account_id", ctx.accountId)
    .eq("request_id", requestId)
    .maybeSingle();
  if (error) {
    console.error(
      "[POST /api/wompi/payment-links] replay lookup error:",
      error.message,
    );
    return undefined;
  }
  if (!data) return undefined;
  const row = data as {
    id: string;
    gateway_link_id: string;
    sent_at: string | null;
  };
  return NextResponse.json({
    id: row.id,
    url: paymentLinkUrl(row.gateway_link_id),
    gatewayLinkId: row.gateway_link_id,
    sent: row.sent_at != null,
  });
}

export async function POST(request: Request) {
  try {
    const ctx = await requireModule("collections");
    // La RLS de payment_links (065) exige admin para insertar; lo
    // reflejamos acá con un 403 claro en vez de dejar que RLS falle.
    if (!hasMinRole(ctx.role, "admin")) {
      throw new ForbiddenError(
        tAuth("requiresRole", { min: tAuth("roleNames.admin") }),
      );
    }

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
    if (requestId !== null && !UUID_RE.test(requestId)) {
      return NextResponse.json({ error: t("invalidBody") }, { status: 400 });
    }

    // Idempotencia (067): replay por (account_id, request_id) ANTES de
    // tocar Wompi ni validar tenancy — un doble click o un retry de red
    // devuelve el link existente (200) sin crear otro cobro ni reenviar
    // el mensaje al chat. Sin requestId, comportamiento clásico (compat).
    if (requestId) {
      const replay = await replayByRequestId(ctx, requestId);
      if (replay) return replay;
    }

    // BYOA: sin cuenta Wompi conectada no hay link posible → 409 con
    // copy accionable (la UI lo muestra tal cual).
    const secrets = await getWompiSecrets(ctx.accountId);
    if (!secrets || secrets.status !== "connected" || !secrets.privateKey) {
      return NextResponse.json({ error: t("notConfigured") }, { status: 409 });
    }

    // Tenancy: contact, deal y conversation deben ser de la cuenta.
    const { data: contact } = await ctx.supabase
      .from("contacts")
      .select("id")
      .eq("id", contactId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!contact) {
      return NextResponse.json({ error: t("contactNotFound") }, { status: 404 });
    }

    if (dealId) {
      const { data: deal } = await ctx.supabase
        .from("deals")
        .select("id")
        .eq("id", dealId)
        .eq("account_id", ctx.accountId)
        .eq("contact_id", contactId)
        .maybeSingle();
      if (!deal) {
        return NextResponse.json({ error: t("dealNotFound") }, { status: 404 });
      }
    }

    let conversation: string | null = null;
    if (conversationId) {
      // La conversación explícita debe ser de la cuenta Y de este
      // contacto: sin el filtro por contact_id, un id válido de otra
      // conversación permitiría mandar el link a un chat ajeno al cobro.
      const { data: conv } = await ctx.supabase
        .from("conversations")
        .select("id")
        .eq("id", conversationId)
        .eq("account_id", ctx.accountId)
        .eq("contact_id", contactId)
        .maybeSingle();
      if (!conv) {
        return NextResponse.json(
          { error: t("conversationNotFound") },
          { status: 404 },
        );
      }
      conversation = conv.id as string;
    } else {
      // Sin conversationId explícito, buscamos el hilo del contacto
      // (uno por contacto, como el find-or-create del composer). NO
      // lo creamos si no existe: enviar el link es conveniencia, no
      // un efecto que deba abrir chats nuevos a espaldas del agente.
      const { data: conv } = await ctx.supabase
        .from("conversations")
        .select("id")
        .eq("contact_id", contactId)
        .eq("account_id", ctx.accountId)
        .maybeSingle();
      conversation = (conv?.id as string) ?? null;
    }

    // 1) Link en Wompi con las claves DEL CLIENTE. El sku viaja con el
    //    id local pre-generado para que gateway y ledger se correlacionen.
    const localId = crypto.randomUUID();
    const client = createWompiClient({
      publicKey: secrets.publicKey,
      privateKey: secrets.privateKey,
    });

    let gatewayLinkId: string;
    try {
      const link = await client.createPaymentLink({
        name,
        description: t("linkDescription", { name }),
        singleUse: true,
        amountInCents: amountCents,
        sku: buildLinkSku(localId),
        // Página pública de gracias (M4/E3B): URL absoluta derivada de
        // NEXT_PUBLIC_SITE_URL vía canonicalUrl. Sin env → undefined y
        // el cliente omite redirect_url (nunca inventamos dominio).
        redirectUrl: canonicalUrl("/gracias") ?? undefined,
      });
      gatewayLinkId = link.id;
    } catch (err) {
      if (err instanceof WompiApiError) {
        console.error(
          "[POST /api/wompi/payment-links] gateway error:",
          err.status,
          err.payload,
        );
        return NextResponse.json({ error: t("gatewayError") }, { status: 502 });
      }
      throw err;
    }

    // 2) Ledger local (RLS admin-write; el role check de arriba lo
    //    garantiza). Si el insert falla, el link de Wompi queda huérfano
    //    — lo logueamos con el gateway_link_id para reconciliar a mano.
    const { data: row, error: insertError } = await ctx.supabase
      .from("payment_links")
      .insert({
        id: localId,
        account_id: ctx.accountId,
        contact_id: contactId,
        deal_id: dealId,
        request_id: requestId,
        gateway_link_id: gatewayLinkId,
        name,
        amount_cents: amountCents,
        currency: "COP",
        status: "open",
        // created ≠ delivered (067): se marca recién tras el envío OK.
        sent_at: null,
      })
      .select("id")
      .maybeSingle();

    if (insertError || !row) {
      if (requestId && isUniqueViolation(insertError)) {
        // Perdimos la carrera concurrente: otro POST con el mismo
        // (account_id, request_id) ya insertó la fila ganadora. El link
        // de Wompi que acabamos de crear queda HUÉRFANO — se loguea con
        // su gateway_link_id para reconciliación manual — y devolvemos
        // la fila ganadora (200), que es la respuesta idempotente correcta.
        console.error(
          "[POST /api/wompi/payment-links] unique race on request_id; orphan gateway link:",
          gatewayLinkId,
        );
        const replay = await replayByRequestId(ctx, requestId);
        if (replay) return replay;
      }
      console.error(
        "[POST /api/wompi/payment-links] insert failed; orphan gateway link:",
        gatewayLinkId,
        insertError?.message,
      );
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }

    const url = paymentLinkUrl(gatewayLinkId);

    // 3) Envío al chat reusando el core del composer (texto plano con
    //    la URL — el mecanismo no necesita media ni plantillas). Un
    //    fallo acá NO revierte el link: se devuelve con sent:false y
    //    la UI ofrece copiarlo/compartirlo manualmente.
    let sent = false;
    if (conversation) {
      try {
        await sendMessageToConversation(ctx.supabase, ctx.accountId, {
          conversationId: conversation,
          messageType: "text",
          contentText: t("chatMessage", { url }),
          senderId: ctx.userId,
        });
        sent = true;
        const { error: sentErr } = await ctx.supabase
          .from("payment_links")
          .update({ sent_at: new Date().toISOString() })
          .eq("id", localId)
          .eq("account_id", ctx.accountId);
        if (sentErr) {
          // No fatal: el link existe y el mensaje salió; sin sent_at la
          // fila se ve como "creado pero no enviado" (peor dato que pérdida).
          console.error(
            "[POST /api/wompi/payment-links] sent_at update failed:",
            sentErr.message,
          );
        }
      } catch (err) {
        // Log rastreable (L2): ids suficientes para investigar el fallo
        // sin levantar la DB a mano.
        console.error(
          "[POST /api/wompi/payment-links] chat send failed:",
          JSON.stringify({
            linkId: localId,
            gatewayLinkId,
            conversationId: conversation,
            accountId: ctx.accountId,
            error: (err as Error)?.message,
          }),
        );
      }
    }

    return NextResponse.json(
      { id: (row as PaymentLinkRow).id, url, gatewayLinkId, sent },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/wompi/payment-links] error:", err);
    return toErrorResponse(err);
  }
}

export async function GET(request: Request) {
  try {
    const ctx = await requireModule("collections");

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
        "id, contact_id, deal_id, gateway_link_id, name, amount_cents, currency, status, paid_at, sent_at, created_at",
      )
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit);

    if (error) {
      console.error("[GET /api/wompi/payment-links] fetch error:", error);
      return NextResponse.json({ error: t("loadFailed") }, { status: 500 });
    }

    const rows = data ?? [];
    const hasMore = rows.length > limit;
    return NextResponse.json({
      links: hasMore ? rows.slice(0, limit) : rows,
      limit,
      offset,
      hasMore,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
