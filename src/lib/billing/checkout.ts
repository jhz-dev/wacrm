// ============================================================
// runCheckout — orquestación del primer cobro de la suscripción
// partrio (T3A.3). Vive en lib (no en la ruta) para ser testeable
// con gateway + DB falsos, y para que el cron de renovaciones
// (T3A.4) comparta las mismas piezas (número de factura, período,
// activación).
//
// Decisiones de diseño:
//  - El monto NUNCA viene del cliente: se lee de `plans` (DB, única
//    fuente de verdad) y se convierte a centavos enteros.
//  - La invoice se crea ANTES de cobrar: su `number` es la
//    `reference` de la transacción, y Wompi rechaza referencias
//    duplicadas con 422 — esa es la idempotencia de cobro.
//  - La tarjeta nunca toca este server: el browser tokeniza contra
//    Wompi con la llave pública y acá llega solo `tok_…`.
//  - 3DS (fix C1, review 2026-12-10): si la fuente nace PENDING se
//    persiste una `checkout_sessions` (064) ligada a la cuenta y se
//    devuelve `checkoutSessionId`. El resume reanuda SOLO sesiones
//    propias del caller y cobra la fuente persistida por el server —
//    un `paymentSourceId` crudo del body ya no existe como entrada.
//  - Multi-gateway (D4): depende de la interfaz PaymentGateway, no
//    de WompiClient.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getT } from "@/lib/i18n/translate";
import { WompiApiError, WompiNotConfiguredError } from "@/lib/wompi/client";
import type { PaymentGateway } from "./gateway";
import { LIVE_SUBSCRIPTION_STATUSES } from "./types";

const t = getT("Billing.checkoutErrors");

export class CheckoutError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CheckoutError";
    this.status = status;
  }
}

/** Traduce errores de pasarela a CheckoutError con copy del catálogo. */
export function toCheckoutError(err: unknown): CheckoutError {
  if (err instanceof CheckoutError) return err;
  if (err instanceof WompiNotConfiguredError) {
    return new CheckoutError(503, err.message);
  }
  if (err instanceof WompiApiError) {
    console.error("[checkout] error de la pasarela:", err.status, err.payload);
    return new CheckoutError(502, t("gatewayError"));
  }
  throw err;
}

export interface InvoiceSnapshot {
  id: string;
  number: string;
  amountCop: number;
  periodStart: string;
  periodEnd: string;
}

export type CheckoutResult =
  | { status: "approved"; invoice: InvoiceSnapshot; subscriptionId: string }
  | { status: "pending"; invoice: InvoiceSnapshot; transactionId: string }
  | {
      status: "three_ds_pending";
      /** Id de la sesión server-side (064) — única llave de resume válida. */
      checkoutSessionId: string;
      threeDsUrl: string | null;
    }
  | { status: "declined"; message: string; invoice: InvoiceSnapshot | null };

export interface RunCheckoutArgs {
  /** Cliente service-role (las tablas de billing son SELECT-only para
   *  clientes — modelo 061). */
  db: SupabaseClient;
  gateway: PaymentGateway;
  accountId: string;
  planId: string;
  customerEmail: string;
  /** Token de tarjeta obtenido en el browser (fase 1 del flujo). */
  cardToken?: string;
  /** Id de la `checkout_sessions` propia del caller, para reanudar
    * después del desafío 3DS. El id CRUDO de la fuente del gateway
    * nunca se acepta del cliente (fix C1). */
  checkoutSessionId?: string;
  acceptanceToken: string;
  acceptPersonalAuth: string;
  now?: Date;
}

/** Fila de `checkout_sessions` (064) usada en el resume. */
interface CheckoutSessionRow {
  id: string;
  plan_id: string;
  payment_source_id: string;
  status: string;
  expires_at: string;
}

// ------------------------------------------------------------
// Fechas y numeración
// ------------------------------------------------------------

export function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** +1 mes calendario (overflow de JS aceptado: 31-ene → 3-mar). */
export function plusOneMonth(d: Date): Date {
  const out = new Date(d.getTime());
  out.setUTCMonth(out.getUTCMonth() + 1);
  return out;
}

export function plusDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

function invoiceNumber(year: number, seq: number): string {
  return `SUB-${year}-${String(seq).padStart(6, "0")}`;
}

/** Próximo número secuencial del año, mirando la última factura. */
export async function nextInvoiceNumber(
  db: SupabaseClient,
  now: Date,
): Promise<string> {
  const year = now.getUTCFullYear();
  const { data } = await db
    .from("billing_invoices")
    .select("number")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const last = (data as { number?: string | null } | null)?.number ?? null;
  const match = last ? /^SUB-(\d{4})-(\d{6})$/.exec(last) : null;
  const seq = match && Number(match[1]) === year ? Number(match[2]) + 1 : 1;
  return invoiceNumber(year, seq);
}

function randomInvoiceNumber(year: number): string {
  return invoiceNumber(year, Math.floor(Math.random() * 999_999) + 1);
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return (
    e?.code === "23505" || /duplicate|unique/i.test(String(e?.message ?? ""))
  );
}

// ------------------------------------------------------------
// runCheckout
// ------------------------------------------------------------

export async function runCheckout(
  args: RunCheckoutArgs,
): Promise<CheckoutResult> {
  const {
    db,
    gateway,
    accountId,
    planId,
    customerEmail,
    cardToken,
    checkoutSessionId,
    acceptanceToken,
    acceptPersonalAuth,
    now = new Date(),
  } = args;

  try {
    if (!acceptanceToken || !acceptPersonalAuth) {
      throw new CheckoutError(400, t("needAcceptance"));
    }
    if (!cardToken && !checkoutSessionId) {
      throw new CheckoutError(400, t("needPaymentMethod"));
    }

    // 0) Resume 3DS (fix C1): la única llave válida es una sesión
    //    propia del caller, pendiente y no expirada, persistida
    //    server-side (064). Se resuelve ANTES de tocar el gateway:
    //    sesión ajena/inexistente → 404 con cero llamadas.
    let session: CheckoutSessionRow | null = null;
    if (checkoutSessionId) {
      const { data: sessionRow } = await db
        .from("checkout_sessions")
        .select("id, plan_id, payment_source_id, status, expires_at")
        .eq("id", checkoutSessionId)
        .eq("account_id", accountId)
        .maybeSingle();
      session = (sessionRow as CheckoutSessionRow | null) ?? null;
      if (
        !session ||
        session.status !== "pending" ||
        new Date(session.expires_at).getTime() <= now.getTime()
      ) {
        throw new CheckoutError(404, t("sessionNotFound"));
      }
    }

    // 1) Plan desde la DB — única fuente de verdad del precio. En el
    //    resume, el plan legítimo es el que la sesión persistió, no el
    //    que el body mande.
    const effectivePlanId = session?.plan_id ?? planId;
    const { data: planRow } = await db
      .from("plans")
      .select("id, name, price_cop_monthly")
      .eq("id", effectivePlanId)
      .eq("is_active", true)
      .maybeSingle();
    const plan = planRow as
      | { id: string; name: string; price_cop_monthly: number }
      | null;
    if (!plan) {
      throw new CheckoutError(404, t("planNotFound"));
    }
    const amountCop = plan.price_cop_monthly;
    const amountInCents = amountCop * 100;

    // 2) Suscripción viva: si ya está `active`, no se doble-cobra.
    const { data: subRow } = await db
      .from("subscriptions")
      .select("id, status")
      .eq("account_id", accountId)
      .in("status", [...LIVE_SUBSCRIPTION_STATUSES])
      .maybeSingle();
    const liveSub = subRow as { id: string; status: string } | null;
    if (liveSub?.status === "active") {
      throw new CheckoutError(409, t("alreadyActive"));
    }

    // 3) Fuente de pago: en el resume se lee SIEMPRE la que la sesión
    //    persistió server-side (nunca un id crudo del cliente); si no,
    //    se crea desde el token del browser.
    const source = session
      ? await gateway.getSource(session.payment_source_id)
      : await gateway.createSource({
          type: "CARD",
          token: cardToken!,
          customerEmail,
          acceptanceToken,
          acceptPersonalAuth,
        });

    if (session && String(source.id) !== session.payment_source_id) {
      // El gateway devolvió otra fuente que la pedida: no se cobra.
      console.error(
        "[checkout] resume con fuente distinta a la persistida:",
        session.payment_source_id,
        source.id,
      );
      throw new CheckoutError(502, t("gatewayError"));
    }

    if (source.status === "pending") {
      if (session) {
        // El desafío sigue abierto: misma sesión, se vuelve a intentar.
        return {
          status: "three_ds_pending",
          checkoutSessionId: session.id,
          threeDsUrl: source.threeDsUrl ?? null,
        };
      }
      // Primera vez PENDING: persistir la fuente ligada a la cuenta
      // (064). El cliente recibe SOLO el id de la sesión.
      const { data: created, error: sessionError } = await db
        .from("checkout_sessions")
        .insert({
          account_id: accountId,
          plan_id: effectivePlanId,
          payment_source_id: source.id,
          status: "pending",
        })
        .select()
        .single();
      if (sessionError || !created) {
        console.error(
          "[checkout] no se pudo persistir la checkout_session:",
          sessionError,
        );
        throw new CheckoutError(500, t("gatewayError"));
      }
      return {
        status: "three_ds_pending",
        checkoutSessionId: String((created as { id: unknown }).id),
        threeDsUrl: source.threeDsUrl ?? null,
      };
    }
    if (source.status !== "available") {
      throw new CheckoutError(402, t("cardRejected"));
    }

    // Defensa en profundidad (C1): la fuente debe pertenecer al email
    // del perfil que paga — no se cobra una fuente abierta por otro.
    const sourceEmail = (source.customerEmail ?? "").trim().toLowerCase();
    if (sourceEmail && sourceEmail !== customerEmail.trim().toLowerCase()) {
      throw new CheckoutError(403, t("sourceEmailMismatch"));
    }

    // 4) Período facturado.
    const periodStart = dateOnly(now);
    const periodEnd = dateOnly(plusOneMonth(now));
    const dueDate = dateOnly(plusDays(now, 5));
    const periodStartIso = now.toISOString();
    const periodEndIso = plusOneMonth(now).toISOString();

    // 5) Invoice ANTES del cobro (su number es la reference única).
    const year = now.getUTCFullYear();
    let number = await nextInvoiceNumber(db, now);
    let invoice: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 3 && !invoice; attempt++) {
      const { data: inserted, error } = await db
        .from("billing_invoices")
        .insert({
          account_id: accountId,
          subscription_id: liveSub?.id ?? null,
          number,
          amount_cop: amountCop,
          status: "open",
          period_start: periodStart,
          period_end: periodEnd,
          due_date: dueDate,
          attempts: 1,
          last_attempt_at: now.toISOString(),
        })
        .select()
        .single();
      if (error) {
        if (!isUniqueViolation(error)) {
          console.error("[checkout] invoice insert falló:", error);
          throw new CheckoutError(500, t("gatewayError"));
        }
        number = randomInvoiceNumber(year); // colisión de secuencia → reintento
        continue;
      }
      invoice = inserted as Record<string, unknown>;
    }
    if (!invoice) {
      throw new CheckoutError(500, t("gatewayError"));
    }
    const invoiceId = String(invoice.id);
    const snapshot: InvoiceSnapshot = {
      id: invoiceId,
      number: String(invoice.number),
      amountCop,
      periodStart,
      periodEnd,
    };

    // 6) Primer cobro (COF recurrente: habilita los 3RI del cron).
    const charge = await gateway.charge({
      reference: snapshot.number,
      amountInCents,
      customerEmail,
      sourceId: source.id,
      acceptanceToken,
      acceptPersonalAuth,
      recurrent: true,
      description: `Suscripción ${plan.name} — partrio`,
    });

    // La sesión se cierra sea cual sea el desenlace del cobro: el
    // desafío 3DS no se puede reanudar dos veces (fix C1).
    if (session) {
      await db
        .from("checkout_sessions")
        .update({ status: "completed" })
        .eq("id", session.id);
    }

    // 7) Resultados posibles.
    if (charge.status === "approved") {
      await db
        .from("billing_invoices")
        .update({
          status: "paid",
          paid_at: now.toISOString(),
          gateway_transaction_id: charge.id,
          failure_code: null,
        })
        .eq("id", invoiceId);

      const subscriptionId = await activateSubscription({
        db,
        accountId,
        planId,
        liveSubId: liveSub?.id ?? null,
        sourceId: source.id,
        customerEmail,
        periodStartIso,
        periodEndIso,
        invoiceId,
      });
      return { status: "approved", invoice: snapshot, subscriptionId };
    }

    if (charge.status === "pending") {
      // Transferencia/PSE: la invoice queda open y el webhook cierra.
      await db
        .from("billing_invoices")
        .update({ gateway_transaction_id: charge.id })
        .eq("id", invoiceId);
      return { status: "pending", invoice: snapshot, transactionId: charge.id };
    }

    // declined / voided / error
    const message = charge.statusMessage || t("cardRejected");
    await db
      .from("billing_invoices")
      .update({
        gateway_transaction_id: charge.id,
        failure_code: `${charge.status.toUpperCase()}: ${message}`,
      })
      .eq("id", invoiceId);
    return { status: "declined", message: t("cardRejected"), invoice: snapshot };
  } catch (err) {
    throw toCheckoutError(err);
  }
}

// ------------------------------------------------------------
// Activación de la suscripción (compartida conceptualmente con el
// webhook; el webhook activa por invoice pagada, esto activa en el
// cobro síncrono aprobado).
// ------------------------------------------------------------

async function activateSubscription(args: {
  db: SupabaseClient;
  accountId: string;
  planId: string;
  liveSubId: string | null;
  sourceId: string;
  customerEmail: string;
  periodStartIso: string;
  periodEndIso: string;
  invoiceId: string;
}): Promise<string> {
  const {
    db,
    accountId,
    planId,
    liveSubId,
    sourceId,
    customerEmail,
    periodStartIso,
    periodEndIso,
    invoiceId,
  } = args;

  const patch = {
    status: "active",
    plan_id: planId,
    current_period_start: periodStartIso,
    current_period_end: periodEndIso,
    gateway_source_token: sourceId,
    gateway_customer_id: customerEmail,
    payment_provider: "wompi",
    cancel_at_period_end: false,
  };

  if (liveSubId) {
    await db.from("subscriptions").update(patch).eq("id", liveSubId);
    return liveSubId;
  }

  // Cuenta legacy sin fila de suscripción: crearla.
  const { data: inserted } = await db
    .from("subscriptions")
    .insert({
      account_id: accountId,
      trial_ends_at: null,
      ...patch,
    })
    .select()
    .single();
  const newId = String((inserted as { id?: unknown } | null)?.id ?? "");
  if (newId) {
    await db
      .from("billing_invoices")
      .update({ subscription_id: newId })
      .eq("id", invoiceId);
  }
  return newId;
}
