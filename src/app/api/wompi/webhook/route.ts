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
// Escrituras solo con service role (modelo 061); las RPCs de billing
// no se usan acá — son updates directos de tablas que el cliente
// jamás puede escribir (RLS SELECT-only).
// ============================================================

import { after, NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/billing/admin-client";
import { readCappedBody } from "@/lib/whatsapp/webhook-body";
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

  // Capa 1 de idempotencia: el ledger. upsert + ignoreDuplicates
  // (patrón del webhook de WhatsApp, issue #367) → data vacío
  // significa "ya lo habíamos recibido".
  const { data: inserted, error: insertError } = await db
    .from("wompi_events")
    .upsert(
      {
        event_id: eventId,
        event: event.event,
        environment: event.environment ?? null,
        payload: event as unknown as Record<string, unknown>,
        received_at: new Date().toISOString(),
      },
      { onConflict: "event_id", ignoreDuplicates: true },
    )
    .select("event_id");

  if (insertError) {
    console.error("[wompi webhook] ledger insert falló:", insertError);
    return;
  }
  if (!Array.isArray(inserted) || inserted.length === 0) {
    console.log(`[wompi webhook] evento duplicado ignorado: ${eventId}`);
    return;
  }

  try {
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

async function processTransaction(
  event: WompiEventEnvelope,
  db: Db,
): Promise<void> {
  const txn = (event.data as { transaction?: Record<string, unknown> })
    ?.transaction;
  if (!txn || typeof txn.id !== "string" || typeof txn.reference !== "string") {
    return;
  }

  const { data: invoice } = await db
    .from("billing_invoices")
    .select(
      "id, number, account_id, subscription_id, status, period_start, period_end",
    )
    .eq("number", baseReference(txn.reference))
    .maybeSingle();

  if (!invoice) {
    // No es una transacción de suscripción partrio (p.ej. link de pago
    // BYOA — E3B extenderá este webhook con ese matching).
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

  // Guarda de estado: ya activa con este mismo período → no-op.
  if (
    sub.status === "active" &&
    sub.current_period_end === invoice.period_end
  ) {
    return;
  }

  await db
    .from("subscriptions")
    .update({
      status: "active",
      current_period_start: invoice.period_start,
      current_period_end: invoice.period_end,
    })
    .eq("id", String(sub.id));
}
