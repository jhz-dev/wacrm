// ============================================================
// collections/payment-links — core de creación de links de cobro
// BYOA (M4/E3B, extraído en T4.4).
//
// `createCollectionLink` es el ÚNICO camino para crear un link de
// pago: lo usa la ruta HTTP (/api/wompi/payment-links, contexto de
// sesión + RLS) y la tool de IA `create_payment_link` (service
// role + gating propio por `account_has_module`). Misma secuencia
// probada para ambos:
//
//   validación defensiva → replay idempotente por (account_id,
//   request_id) → getWompiSecrets (BYOA, nunca claves nuestras) →
//   tenancy de contact/deal/conversation → createWompiClient +
//   createPaymentLink → insert ledger `payment_links` → envío
//   opcional al chat vía `sendMessageToConversation` (el core del
//   composer).
//
// Contrato de errores: NUNCA lanza por fallos esperables — devuelve
// un discriminante `status` que cada caller traduce a su medio
// (HTTP status la ruta; resultado de tool en español la IA). Solo
// bugs inesperados propagan (la ruta los envuelve en toErrorResponse
// y el loop de tools en un reintento/degrade).
//
// Reglas duras (heredadas de la ruta): monto SIEMPRE entero positivo
// en centavos COP y sku interno derivado del id local (≤36 chars)
// para reconciliación webhook. Crear el link y entregarlo son dos
// responsabilidades: un fallo de Meta NO pierde un cobro ya creado
// (`sent:false`).
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import { isUniqueViolation } from "@/lib/contacts/dedupe";
import { getT } from "@/lib/i18n/translate";
import { canonicalUrl } from "@/lib/site-url";
import { getWompiSecrets } from "@/lib/wompi/byoa-config";
import {
  createWompiClient,
  paymentLinkUrl,
  WompiApiError,
} from "@/lib/wompi/client";
import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

import { computePaymentLinkExpiry } from "./lifecycle";
import { scheduleCollectionReminders } from "./reminders";

const t = getT("Collections.api");

/** Tope superior del monto: `payment_links.amount_cents` es INTEGER
 *  (065) y Wompi opera `amount_in_cents` entero — 2^31-1 centavos
 *  (COP 21.474.836,47). Sobre el tope, error en claro antes de llegar
 *  al insert (que fallaría por overflow de la columna). */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

/** Prefijo del sku interno: permite reconocer links creados por
 *  Chatteo en el dashboard de Wompi del cliente. */
const SKU_PREFIX = "PRT-";
/** Wompi: sku de máximo 36 caracteres. */
const SKU_MAX_LENGTH = 36;

/** Formato UUID (v4 típico del panel) para `requestId` — la columna
 *  `request_id` es UUID en DB (067); un valor inválido reventaría el
 *  insert, mejor error en claro. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tope del concepto del cobro (J2 FIX 3, re-aplicado en el merge de I2):
 *  `name` viaja a Wompi, al ledger y al checkout del cliente — sin cota,
 *  un caller (o un modelo) podría pegar un texto arbitrariamente largo en
 *  los tres. Slice SECO tras trim (sin indicador "…"): 100 chars alcanzan
 *  de sobra para un concepto y un truncamiento con adornos ensucia la
 *  reconciliación. */
export const LINK_NAME_MAX_LENGTH = 100;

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
 * string). Todo lo demás → null (el caller responde 400 / error de tool).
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

/**
 * Entrada del core. `db` es CUALQUIER cliente Supabase cuyo role
 * pueda escribir `payment_links` con filtros explícitos por
 * `accountId`: la ruta pasa el cliente SSR del admin (RLS alineada)
 * y la tool de IA pasa el service role (RLS bypaseada — el gating
 * vive en `account_has_module` + tenancy explícita de esta función).
 */
export interface CreateCollectionLinkArgs {
  db: SupabaseClient;
  accountId: string;
  contactId: string;
  /** Opcional: el deal debe pertenecer a la cuenta Y al contacto. */
  dealId?: string | null;
  /** Opcional (S6): cita de agendamiento dueña del abono. Debe
   *  pertenecer a la cuenta y al contacto; se persiste en
   *  `payment_links.appointment_id` para reconciliar el depósito. */
  appointmentId?: string | null;
  /** Opcional: conversación explícita (debe ser de la cuenta y del
    * contacto). Sin ella se resuelve el hilo del contacto; si el
    * contacto no tiene conversación, el link se crea igual (sent:false)
    * — nunca creamos chats a espaldas del agente. */
  conversationId?: string | null;
  /** Entero positivo en centavos COP, ≤ MAX_AMOUNT_CENTS. */
  amountCents: number;
  /** Concepto del cobro (no vacío). */
  name: string;
  /** Clave de idempotencia UUID (067): mismo (account_id, request_id)
    *  ⇒ replay del link existente sin tocar Wompi ni reenviar al chat. */
  requestId?: string | null;
  /** Enviar la URL al chat como texto plano vía el core del composer.
    *  Default false: crear y entregar son responsabilidades distintas;
    *  la ruta y la tool de IA lo piden explícitamente. */
  sendToChat?: boolean;
  /** `senderId` de auditoría para el mensaje saliente (usuario dueño
    *  del config en la tool; caller autenticado en la ruta). */
  senderUserId?: string | null;
}

/** Link creado (o reproducido por idempotencia). */
export interface CollectionLinkCreated {
  status: "created" | "replayed";
  id: string;
  url: string;
  gatewayLinkId: string;
  /** True solo si el envío al chat salió Y (en creación) se marcó
    *  `sent_at`. En replay refleja el `sent_at` persistido. */
  sent: boolean;
  /** Vencimiento local (y de Wompi) del link, ISO-8601. Opcional para
   *  callers/tests previos a la migración 105; nullable en filas legacy. */
  expiresAt?: string | null;
}

/** Fallos esperables — el caller los traduce (HTTP status / error ES
 *  al modelo). Nunca excepciones. */
export type CollectionLinkFailure =
  | { status: "invalid_amount" }
  | { status: "amount_too_large" }
  | { status: "invalid_name" }
  | { status: "invalid_request_id" }
  | { status: "not_configured" }
  | { status: "contact_not_found" }
  | { status: "deal_not_found" }
  | { status: "appointment_not_found" }
  | { status: "conversation_not_found" }
  | { status: "gateway_error" }
  | { status: "save_failed" };

export type CreateCollectionLinkResult =
  | CollectionLinkCreated
  | CollectionLinkFailure;

/**
 * Replay idempotente: si ya existe una fila (account_id, request_id),
 * devuelve ESE link (la URL se rederiva del gateway_link_id persistido;
 * `sent` refleja sent_at). undefined → no hay replay (o el lookup falló
 * y seguimos con la creación, donde el UNIQUE de 067 queda de último
 * cinturón).
 */
async function replayByRequestId(
  db: SupabaseClient,
  accountId: string,
  requestId: string,
): Promise<CollectionLinkCreated | undefined> {
  const { data, error } = await db
    .from("payment_links")
    .select("id, gateway_link_id, sent_at, expires_at")
    .eq("account_id", accountId)
    .eq("request_id", requestId)
    .maybeSingle();
  if (error) {
    console.error(
      "[collections createCollectionLink] replay lookup error:",
      error.message,
    );
    return undefined;
  }
  if (!data) return undefined;
  const row = data as {
    id: string;
    gateway_link_id: string;
    sent_at: string | null;
    expires_at?: string | null;
  };
  return {
    status: "replayed",
    id: row.id,
    url: paymentLinkUrl(row.gateway_link_id),
    gatewayLinkId: row.gateway_link_id,
    sent: row.sent_at != null,
    expiresAt: row.expires_at ?? null,
  };
}

/**
 * El core de creación — ver el header del módulo por la secuencia y
 * el contrato. Orden deliberado (idéntico al de la ruta histórica):
 * validación → replay → secrets → tenancy → Wompi → ledger → envío.
 */
export async function createCollectionLink(
  args: CreateCollectionLinkArgs,
): Promise<CreateCollectionLinkResult> {
  const {
    db,
    accountId,
    contactId,
    dealId = null,
    appointmentId = null,
    conversationId = null,
    amountCents,
    name,
    requestId = null,
    sendToChat = false,
    senderUserId = null,
  } = args;

  // Validación defensiva: la ruta ya pre-valida el body HTTP, pero la
  // tool de IA y futuros callers entran por acá — el contrato (entero
  // positivo ≤ tope INTEGER, name no vacío, requestId UUID) se cumple
  // SIEMPRE antes de tocar Wompi.
  if (
    typeof amountCents !== "number" ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0
  ) {
    return { status: "invalid_amount" };
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    return { status: "amount_too_large" };
  }
  if (typeof name !== "string" || !name.trim()) {
    return { status: "invalid_name" };
  }
  if (requestId !== null && !UUID_RE.test(requestId)) {
    return { status: "invalid_request_id" };
  }
  if (appointmentId !== null && !UUID_RE.test(appointmentId)) {
    return { status: "invalid_request_id" };
  }
  // J2 FIX 3: cota dura del concepto — trim + slice seco. TODO lo que
  // sigue (Wompi, ledger, mensaje al chat) usa `safeName`.
  const safeName = name.trim().slice(0, LINK_NAME_MAX_LENGTH);

  // Idempotencia (067): replay por (account_id, request_id) ANTES de
  // tocar Wompi ni validar tenancy — un doble click, un retry de red o
  // una tool que repite el mismo turno devuelve el link existente sin
  // crear otro cobro ni reenviar el mensaje al chat.
  if (requestId) {
    const replay = await replayByRequestId(db, accountId, requestId);
    if (replay) return replay;
  }

  // BYOA: sin cuenta Wompi conectada no hay link posible.
  const secrets = await getWompiSecrets(accountId);
  if (!secrets || secrets.status !== "connected" || !secrets.privateKey) {
    return { status: "not_configured" };
  }

  // Tenancy: contact, deal y conversation deben ser de la cuenta.
  const { data: contact } = await db
    .from("contacts")
    .select("id")
    .eq("id", contactId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (!contact) {
    return { status: "contact_not_found" };
  }

  // Vencimiento del deal (DATE 'YYYY-MM-DD') para los recordatorios de
  // cobranza (T3B.5 FIX 1). Se captura en la verificación de tenancy.
  let dealDueDate: string | null = null;
  if (dealId) {
    const { data: deal } = await db
      .from("deals")
      .select("id, expected_close_date")
      .eq("id", dealId)
      .eq("account_id", accountId)
      .eq("contact_id", contactId)
      .maybeSingle();
    if (!deal) {
      return { status: "deal_not_found" };
    }
    dealDueDate = (deal.expected_close_date as string | null) ?? null;
  }

  if (appointmentId) {
    // El abono debe pertenecer a la cuenta Y al mismo contacto del link
    // (misma regla que deal/conversation: nunca cobrar a un tercero).
    const { data: appointment } = await db
      .from("appointments")
      .select("id, contact_id")
      .eq("id", appointmentId)
      .eq("account_id", accountId)
      .eq("contact_id", contactId)
      .maybeSingle();
    if (!appointment) {
      return { status: "appointment_not_found" };
    }
  }

  let conversation: string | null = null;
  if (conversationId) {
    // La conversación explícita debe ser de la cuenta Y de este
    // contacto: sin el filtro por contact_id, un id válido de otra
    // conversación permitiría mandar el link a un chat ajeno al cobro.
    const { data: conv } = await db
      .from("conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("account_id", accountId)
      .eq("contact_id", contactId)
      .maybeSingle();
    if (!conv) {
      return { status: "conversation_not_found" };
    }
    conversation = conv.id as string;
  } else {
    // Sin conversationId explícito, buscamos el hilo del contacto
    // (uno por contacto, como el find-or-create del composer). NO
    // lo creamos si no existe: enviar el link es conveniencia, no
    // un efecto que deba abrir chats nuevos a espaldas del agente.
    const { data: conv } = await db
      .from("conversations")
      .select("id")
      .eq("contact_id", contactId)
      .eq("account_id", accountId)
      .maybeSingle();
    conversation = (conv?.id as string) ?? null;
  }

  // 1) Link en Wompi con las claves DEL CLIENTE. El sku viaja con el
  //    id local pre-generado para que gateway y ledger se correlacionen.
  const localId = crypto.randomUUID();
  const createdAt = new Date();
  const expiresAtIso = computePaymentLinkExpiry(createdAt).toISOString();
  const client = createWompiClient({
    publicKey: secrets.publicKey,
    privateKey: secrets.privateKey,
  });

  let gatewayLinkId: string;
  try {
    const link = await client.createPaymentLink({
      name: safeName,
      description: t("linkDescription", { name: safeName }),
      singleUse: true,
      amountInCents: amountCents,
      sku: buildLinkSku(localId),
      // Vencimiento aplicado también en Wompi (30 días por defecto).
      expiresAt: expiresAtIso,
      // Página pública de gracias (M4/E3B): URL absoluta derivada de
      // NEXT_PUBLIC_SITE_URL vía canonicalUrl. Sin env → undefined y
      // el cliente omite redirect_url (nunca inventamos dominio).
      redirectUrl: canonicalUrl("/gracias") ?? undefined,
    });
    gatewayLinkId = link.id;
  } catch (err) {
    if (err instanceof WompiApiError) {
      console.error(
        "[collections createCollectionLink] gateway error:",
        err.status,
        err.payload,
      );
      return { status: "gateway_error" };
    }
    throw err;
  }

  // 2) Ledger local (la ruta lo garantiza con su role check admin; la
  //    tool entra con service role y gating por módulo). Si el insert
  //    falla, el link de Wompi queda huérfano — lo logueamos con el
  //    gateway_link_id para reconciliar a mano.
  const { data: row, error: insertError } = await db
    .from("payment_links")
    .insert({
      id: localId,
      account_id: accountId,
      contact_id: contactId,
      deal_id: dealId,
      appointment_id: appointmentId,
      request_id: requestId,
      gateway_link_id: gatewayLinkId,
      name: safeName,
      amount_cents: amountCents,
      currency: "COP",
      status: "open",
      expires_at: expiresAtIso,
      // created ≠ delivered (067): se marca recién tras el envío OK.
      sent_at: null,
    })
    .select("id")
    .maybeSingle();

  if (insertError || !row) {
    if (requestId && isUniqueViolation(insertError)) {
      // Perdimos la carrera concurrente: otro caller con el mismo
      // (account_id, request_id) ya insertó la fila ganadora. El link
      // de Wompi que acabamos de crear queda HUÉRFANO — se loguea con
      // su gateway_link_id para reconciliación manual — y devolvemos
      // la fila ganadora, que es la respuesta idempotente correcta.
      console.error(
        "[collections createCollectionLink] unique race on request_id; orphan gateway link:",
        gatewayLinkId,
      );
      const replay = await replayByRequestId(db, accountId, requestId);
      if (replay) return replay;
    }
    console.error(
      "[collections createCollectionLink] insert failed; orphan gateway link:",
      gatewayLinkId,
      insertError?.message,
    );
    return { status: "save_failed" };
  }

  const url = paymentLinkUrl(gatewayLinkId);

  // 3) Envío al chat reusando el core del composer (texto plano con
  //    la URL — el mecanismo no necesita media ni plantillas). Un
  //    fallo acá NO revierte el link: se devuelve con sent:false y
  //    el caller ofrece copiarlo/compartirlo manualmente.
  let sent = false;
  if (sendToChat && conversation) {
    try {
      await sendMessageToConversation(db, accountId, {
        conversationId: conversation,
        messageType: "text",
        contentText: t("chatMessage", { url }),
        senderId: senderUserId,
      });
      sent = true;
      const { error: sentErr } = await db
        .from("payment_links")
        .update({ sent_at: new Date().toISOString() })
        .eq("id", localId)
        .eq("account_id", accountId);
      if (sentErr) {
        // No fatal: el link existe y el mensaje salió; sin sent_at la
        // fila se ve como "creado pero no enviado" (peor dato que pérdida).
        console.error(
          "[collections createCollectionLink] sent_at update failed:",
          sentErr.message,
        );
      }
    } catch (err) {
      // Log rastreable (L2): ids suficientes para investigar el fallo
      // sin levantar la DB a mano.
      console.error(
        "[collections createCollectionLink] chat send failed:",
        JSON.stringify({
          linkId: localId,
          gatewayLinkId,
          conversationId: conversation,
          accountId,
          error: (err as Error)?.message,
        }),
      );
    }
  }

  // 4) Recordatorios de cobranza (T3B.5): con el link YA creado, si el
  //    deal tiene vencimiento se programa la secuencia Ley 2300 (día
  //    -2/+1/+3 vía nextLegalSlot). Best-effort puro: scheduleCollection-
  //    Reminders no lanza por contrato y este try/catch es el segundo
  //    cinturón — NADA de esto puede romper la creación del link.
  //
  //    db del ENGINE (service-role), no el del caller: la ruta pasa un
  //    cliente SSR con RLS y `automation_pending_executions` no tiene
  //    políticas para usuarios autenticados (006) — el insert moriría
  //    en silencio. El engine de automations escribe esas filas con su
  //    propio admin-client; acá usamos exactamente ese cliente.
  if (dealId && dealDueDate) {
    try {
      await scheduleCollectionReminders({
        db: supabaseAdmin(),
        accountId,
        dealId,
        dueDate: dealDueDate,
      });
    } catch (err) {
      console.error(
        "[collections createCollectionLink] reminder scheduling failed:",
        JSON.stringify({
          dealId,
          accountId,
          error: (err as Error)?.message,
        }),
      );
    }
  }

  return {
    status: "created",
    id: (row as { id: string }).id,
    url,
    gatewayLinkId,
    sent,
    expiresAt: expiresAtIso,
  };
}
