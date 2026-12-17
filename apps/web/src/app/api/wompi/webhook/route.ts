// ============================================================
// /api/wompi/webhook — eventos de la pasarela (T3A.2).
//
// Patrón del webhook de WhatsApp: POST con body capped, verificación
// de firma ANTES de cualquier efecto, 2xx rápido y procesamiento en
// `after()`. Wompi reintenta hasta 3 veces en 24h si no recibe 200,
// así que responder rápido también es confiabilidad de entrega.
//
// Seguridad (docs.wompi.co "Eventos"): el checksum SHA256 viaja en el
// header `X-Event-Checksum` Y en `signature.checksum`; se reconstruye
// con los `signature.properties` del propio evento (la doc prohíbe
// asumirlos fijos) + `timestamp` + WOMPI_WEBHOOK_SECRET. Firma
// inválida → 401, sin procesar nada. Sin secreto configurado → 503
// (fail-closed: preferimos perder entregas — Wompi reintenta — antes
// que procesar eventos sin autenticar).
//
// Idempotencia doble:
//   1. Ledger `wompi_events` (061): event_id derivado y PK; el insert
//      con ignoreDuplicates detecta re-entregas.
//   2. Guardas de estado: invoice ya `paid` no se vuelve a pagar ni
//      re-activa la suscripción.
//
// Correlación: las transacciones de suscripción llevan reference
// `SUB-<año>-<seq>` (primer intento) o `SUB-<año>-<seq>-R<n>`
// (reintentos de dunning) — el sufijo se recorta y se busca la
// invoice por `number`. Referencias que no matchean (p.ej. links de
// pago BYOA de E3B) quedan solo en el ledger.
//
// Rama BYOA (T3B.4): si `event.data.transaction.payment_link_id`
// matchea una fila de `payment_links` (lookup GLOBAL por
// gateway_link_id — la fila identifica la cuenta dueña), la firma se
// verifica con el `webhook_secret_enc` de ESA cuenta (claves del
// cliente, 065), NO con WOMPI_WEBHOOK_SECRET. Sin secret guardado →
// 401 fail-closed + log operatorio (el onboarding H4 instruye
// configurarlo en Ajustes → Pagos); firma inválida → 401. Los DOS
// 401 devuelven el mismo body genérico (indistinguibles sin
// autenticar); el detalle vive solo en el log server-side. Link
// desconocido → cae al flujo de suscripción de abajo intacto. La
// reconciliación vive en src/lib/wompi/reconcile.ts.
//
// Escrituras solo con service role (modelo 061); las RPCs de billing
// no se usan acá — son updates directos de tablas que el cliente
// jamás puede escribir (RLS SELECT-only).
// ============================================================

import { after, NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/billing/admin-client";
import { normalizeBillingInterval } from "@/lib/billing/types";
import { readCappedBody } from "@/lib/whatsapp/webhook-body";
import { getWompiSecrets } from "@/lib/wompi/byoa-config";
import {
  extractPaymentLinkId,
  findPaymentLinkByGatewayId,
  processByoaEvent,
  recordEvent,
} from "@/lib/wompi/reconcile";
import {
  verifyEventSignature,
  type WompiEventEnvelope,
} from "@/lib/wompi/signature";

// El fan-out de procesamiento es chico (2-3 writes), pero after() corre
// dentro del budget de la ruta — mismo margen que el webhook de WhatsApp.
export const maxDuration = 60;

type Db = ReturnType<typeof supabaseAdmin>;

interface InvoiceRow {
  id: string;
  number: string | null;
  account_id: string;
  subscription_id: string | null;
  plan_id: string | null;
  seats?: number | null;
  billing_interval?: string | null;
  status: string;
  period_start: string;
  period_end: string;
}

/** event_id del ledger: estable para re-entregas del MISMO evento y
 *  distinto entre eventos distintos de la misma transacción. */
export function buildEventId(event: WompiEventEnvelope): string {
  const txn = (event.data as { transaction?: { id?: unknown } } | undefined)
    ?.transaction;
  const txnId = txn?.id != null ? String(txn.id) : "";
  return `${event.event}:${txnId}:${event.timestamp}`;
}

/** `SUB-2026-000001-R2` → `SUB-2026-000001` (la referencia base es el
 *  `number` de la invoice; cada intento suma un sufijo -R<n>). */
export function baseReference(reference: string): string {
  return reference.replace(/-R\d+$/, "");
}

export async function POST(request: Request) {
  const raw = await readCappedBody(request);
  if (raw === null) {
    return NextResponse.json(
      { error: "Payload demasiado grande" },
      { status: 413 },
    );
  }

  let event: WompiEventEnvelope;
  try {
    event = JSON.parse(raw) as WompiEventEnvelope;
  } catch {
    return NextResponse.json({ error: "JSON inválido" }, { status: 400 });
  }

  const headerChecksum = request.headers.get("x-event-checksum");

  // ------------------------------------------------------------
  // Rama BYOA (T3B.4): el payment_link_id identifica la fila del
  // ledger y la fila identifica la cuenta, cuya clave de eventos
  // (webhook_secret_enc, 065) es la que firma este evento. Un link
  // desconocido NO es error: cae al flujo de suscripción de abajo.
  // Un fallo de decrypt de getWompiSecrets se propaga (500) —
  // preferimos el reintento de Wompi antes que procesar sin
  // autenticar (fail-closed, espejo de byoa-config).
  // ------------------------------------------------------------
  const paymentLinkId = extractPaymentLinkId(event);
  if (paymentLinkId) {
    const link = await findPaymentLinkByGatewayId(
      supabaseAdmin(),
      paymentLinkId,
    );
    if (link) {
      const secrets = await getWompiSecrets(link.account_id);
      if (!secrets?.webhookSecret) {
        // Fail-closed: sin secret guardado no hay forma de autenticar
        // el evento. Log operatorio — el onboarding (H4) instruye al
        // cliente a configurar el secret de eventos en Ajustes → Pagos.
        console.error(
          `[wompi webhook][BYOA] cuenta ${link.account_id} sin webhook secret guardado — evento ${paymentLinkId} rechazado (fail-closed); configurar en Ajustes → Pagos (onboarding H4)`,
        );
        // L3: body IDÉNTICO al de firma inválida — un 401 distinguible
        // permitiría sondear existencia de links/secrets sin autenticar.
        // El detalle (qué falló y de qué cuenta) vive solo en el log.
        return NextResponse.json(
          { error: "Firma inválida" },
          { status: 401 },
        );
      }
      if (!verifyEventSignature(event, secrets.webhookSecret, headerChecksum)) {
        console.warn(
          `[wompi webhook][BYOA] firma inválida para la cuenta ${link.account_id} — evento rechazado`,
        );
        return NextResponse.json(
          { error: "Firma inválida" },
          { status: 401 },
        );
      }
      const byoaEventId = buildEventId(event);
      after(async () => {
        await processByoaEvent(event, byoaEventId, link);
      });
      return NextResponse.json({ received: true });
    }
  }

  // ------------------------------------------------------------
  // Flujo de suscripción Chatteo (T3A.2): firma con el secret de
  // eventos de NUESTRA cuenta (env).
  // ------------------------------------------------------------
  const secret = process.env.WOMPI_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error(
      "[wompi webhook] WOMPI_WEBHOOK_SECRET no configurado — rechazando evento",
    );
    return NextResponse.json(
      { error: "Webhook de pagos no configurado" },
      { status: 503 },
    );
  }

  if (!verifyEventSignature(event, secret, headerChecksum)) {
    console.warn("[wompi webhook] firma inválida — evento rechazado");
    return NextResponse.json({ error: "Firma inválida" }, { status: 401 });
  }

  const eventId = buildEventId(event);

  // 2xx rápido; Wompi no debe esperar por nuestros writes.
  after(async () => {
    await processEvent(event, eventId);
  });

  return NextResponse.json({ received: true });
}

async function processEvent(
  event: WompiEventEnvelope,
  eventId: string,
): Promise<void> {
  const db = supabaseAdmin();

  try {
    // Capa 1 de idempotencia: el ledger (helper compartido con la rama
    // BYOA — upsert + ignoreDuplicates, patrón del webhook de WhatsApp,
    // issue #367). false significa "ya lo habíamos recibido" (o falló
    // el insert): en ambos casos no se procesa. DENTRO del try (T7):
    // un throw del driver no puede escapar del callback de after().
    const isNew = await recordEvent(db, event, eventId);
    if (!isNew) return;

    if (event.event === "transaction.updated") {
      await processTransaction(event, db);
    }
    // Otros eventos (nequi_token.updated, bancolombia_transfer_token.updated…)
    // quedan en el ledger para el runbook; E3A solo automatiza transacciones.
    await db
      .from("wompi_events")
      .update({ processed_at: new Date().toISOString() })
      .eq("event_id", eventId);
  } catch (err) {
    // processed_at queda NULL → el runbook (T6.4) detecta eventos
    // recibidos pero no procesados. Nunca re-lanzamos: el 200 ya salió.
    console.error("[wompi webhook] procesamiento falló:", err);
  }
}

interface AddonPurchaseRow {
  id: string;
  account_id: string;
  status: string;
  invoice_id: string | null;
}

/**
 * Rama de paquetes one-time de IA (migración 094): se resuelve ANTES
 * de las invoices de suscripción por `gateway_reference = ADD-<id>`.
 * Nunca activa ni toca la suscripción. Devuelve true si la referencia
 * pertenece a una compra de add-on (haya o no efectos), false si no
 * matchea ninguna fila (cae al flujo de suscripción intacto).
 */
async function processAddonTransaction(
  txn: Record<string, unknown>,
  reference: string,
  db: Db,
): Promise<boolean> {
  const { data: purchaseRow, error: purchaseErr } = await db
    .from("ai_addon_purchases")
    .select("id, account_id, status, invoice_id")
    .eq("gateway_reference", reference)
    .maybeSingle();
  if (purchaseErr) {
    console.error(
      "[wompi webhook][addon][CRÍTICO] lookup de ai_addon_purchases falló — el evento cae al flujo de suscripción:",
      purchaseErr.message,
    );
    return false;
  }
  const purchase = (purchaseRow as AddonPurchaseRow | null) ?? null;
  if (!purchase) return false;

  const status = String(txn.status);
  const purchaseStatus = String(purchase.status);
  const txnId = String(txn.id);

  if (status === "APPROVED") {
    if (purchaseStatus === "paid") return true; // capa 2: replay ya pagado
    if (purchaseStatus !== "pending") {
      // failed/void son terminales: no se resucita la compra ni se
      // activa la suscripción. Plata sobre estado no-paid → revisión.
      console.error(
        `[wompi webhook][addon][CRÍTICO] cobro APPROVED (txn ${txnId}) sobre compra ${purchase.id} en estado ${purchaseStatus} — no se acredita; requiere revisión/reembolso manual`,
      );
      return true;
    }

    const { data: granted, error: grantErr } = await db.rpc(
      "grant_ai_addon_purchase",
      {
        p_purchase_id: purchase.id,
        p_account_id: purchase.account_id,
        p_gateway_transaction_id: txnId,
      },
    );
    if (grantErr) {
      // Deja processed_at NULL: el runbook detecta el evento a medias.
      throw new Error(
        `grant_ai_addon_purchase failed for purchase ${purchase.id}: ${grantErr.message}`,
      );
    }
    if (granted !== true) {
      // Carrera con checkout/webhook o compra vencida (borde de mes).
      console.error(
        `[wompi webhook][addon] grant_ai_addon_purchase devolvió false para la compra ${purchase.id} (txn ${txnId})`,
      );
    }

    if (purchase.invoice_id) {
      await db
        .from("billing_invoices")
        .update({
          status: "paid",
          paid_at:
            typeof txn.finalized_at === "string"
              ? txn.finalized_at
              : new Date().toISOString(),
          gateway_transaction_id: txnId,
          failure_code: null,
        })
        .eq("id", purchase.invoice_id);
    }
    return true;
  }

  if (status === "DECLINED" || status === "VOIDED" || status === "ERROR") {
    if (purchaseStatus === "paid") {
      console.error(
        `[wompi webhook][addon][CRÍTICO] ${status} (txn ${txnId}) sobre compra ${purchase.id} ya pagada — no se pisa paid; requiere revisión`,
      );
      return true;
    }
    if (purchaseStatus !== "pending") return true;

    const message =
      typeof txn.status_message === "string" && txn.status_message
        ? `: ${txn.status_message}`
        : "";
    const failureCode = `${status}${message}`;

    await db
      .from("ai_addon_purchases")
      .update({
        status: "failed",
        failure_code: failureCode,
        gateway_transaction_id: txnId,
      })
      .eq("id", purchase.id)
      .eq("status", "pending");

    if (purchase.invoice_id) {
      await db
        .from("billing_invoices")
        .update({
          status: "failed",
          failure_code: failureCode,
          gateway_transaction_id: txnId,
        })
        .eq("id", purchase.invoice_id)
        .eq("status", "open");
    }
  }
  return true;
}

async function processTransaction(
  event: WompiEventEnvelope,
  db: Db,
): Promise<void> {
  const txn = (event.data as { transaction?: Record<string, unknown> })
    ?.transaction;
  if (!txn || typeof txn.id !== "string" || typeof txn.reference !== "string") {
    return;
  }

  const reference = baseReference(txn.reference);
  // Paquetes one-time de IA primero: su referencia ADD-<id> nunca debe
  // caer en activateSubscription ni colisionar con SUB-.
  const addonHandled = await processAddonTransaction(txn, reference, db);
  if (addonHandled) return;

  const { data: invoice } = await db
    .from("billing_invoices")
    .select(
      "id, number, account_id, subscription_id, plan_id, seats, billing_interval, status, period_start, period_end",
    )
    .eq("number", reference)
    .maybeSingle();

  if (!invoice) {
    // No es una transacción de suscripción Chatteo. Los links BYOA
    // tienen su propia rama en el POST (reconcile.ts) y solo llegan
    // acá si el payment_link_id no matcheó ninguna fila del ledger.
    return;
  }
  const inv = invoice as InvoiceRow;
  const status = String(txn.status);

  if (status === "APPROVED") {
    if (inv.status === "paid") return; // capa 2 de idempotencia
    if (inv.status === "void") {
      // FIX HIGH-1(a): `void` es TERMINAL. Un checkout posterior voideó
      // esta invoice (M4: reemplazada por un intento nuevo) pero el
      // cobro del gateway igual existía — p.ej. un PSE pendiente que se
      // acreditó después del void. NO se resucita a paid ni se activa
      // la suscripción: entró dinero sobre una invoice anulada, lo que
      // exige decisión humana (reembolso o re-aplicación manual).
      // Alerta de ALTA severidad para el runbook de soporte.
      console.error(
        `[wompi webhook][CRÍTICO] cobro APPROVED (txn ${txn.id}) sobre invoice ${inv.id} VOIDADA — no se marca paid ni se activa; requiere reembolso manual`,
      );
      return;
    }
    await db
      .from("billing_invoices")
      .update({
        status: "paid",
        paid_at:
          typeof txn.finalized_at === "string"
            ? txn.finalized_at
            : new Date().toISOString(),
        gateway_transaction_id: txn.id,
        failure_code: null,
      })
      .eq("id", inv.id);
    await activateSubscription(inv, db);
    return;
  }

  if (status === "DECLINED" || status === "VOIDED" || status === "ERROR") {
    const message =
      typeof txn.status_message === "string" && txn.status_message
        ? `: ${txn.status_message}`
        : "";
    // La invoice SIGUE open: el cron de dunning (T3A.4) decide cuándo
    // reintentar y cuándo marcarla failed + past_due.
    await db
      .from("billing_invoices")
      .update({ failure_code: `${status}${message}` })
      .eq("id", inv.id);
  }
}

async function activateSubscription(invoice: InvoiceRow, db: Db): Promise<void> {
  let sub: Record<string, unknown> | null = null;

  if (invoice.subscription_id) {
    const { data } = await db
      .from("subscriptions")
      .select("*")
      .eq("id", invoice.subscription_id)
      .maybeSingle();
    sub = data as Record<string, unknown> | null;
  }
  if (!sub) {
    const { data } = await db
      .from("subscriptions")
      .select("*")
      .eq("account_id", invoice.account_id)
      .in("status", ["trialing", "active", "past_due"])
      .maybeSingle();
    sub = data as Record<string, unknown> | null;
  }
  if (!sub) {
    // TODO(T3B.4, webhook BYOA): invoice pagada sin suscripción viva.
    // Limitación conocida — NO se toca en esta wave. Ocurre en dos casos:
    //   1) cuenta legacy cuyo INSERT/UPDATE de activación sincrónica falló
    //      (checkout deja la invoice VOID + 500, fix M3a), y
    //   2) PSE cobrado por webhook sin sub previa.
    // Hoy solo logueamos y salimos; la wave T3B.4 debe crear/reactivar la
    // suscripción desde acá para que el cobro no quede huérfano.
    console.error(
      `[wompi webhook] invoice ${invoice.id} pagada sin suscripción viva`,
    );
    return;
  }

  // Plan destino: la invoice manda cuando lo trae (upgrades, incluido
  // PSE pendiente que se acredita después); legacy cae al plan actual.
  const targetPlanId =
    invoice.plan_id ?? (typeof sub.plan_id === "string" ? sub.plan_id : null);

  const invoiceInterval = normalizeBillingInterval(invoice.billing_interval);
  // Guarda de estado: ya activa con este mismo período, plan e intervalo → no-op.
  if (
    sub.status === "active" &&
    sub.current_period_end === invoice.period_end &&
    (targetPlanId === null || sub.plan_id === targetPlanId) &&
    normalizeBillingInterval(sub.billing_interval) === invoiceInterval
  ) {
    return;
  }

  const invoiceSeats = Number(invoice.seats ?? 1);
  const seats =
    Number.isFinite(invoiceSeats) && invoiceSeats >= 1
      ? Math.floor(invoiceSeats)
      : 1;
  const patch: Record<string, unknown> = {
    status: "active",
    current_period_start: invoice.period_start,
    current_period_end: invoice.period_end,
    seats,
    billing_interval: invoiceInterval,
  };
  if (targetPlanId) patch.plan_id = targetPlanId;
  await db
    .from("subscriptions")
    .update(patch)
    .eq("id", String(sub.id));
}
