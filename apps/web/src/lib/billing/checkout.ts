// ============================================================
// runCheckout — orquestación del primer cobro de la suscripción
// Chatteo (T3A.3). Vive en lib (no en la ruta) para ser testeable
// con gateway + DB falsos, y para que el cron de renovaciones
// (T3A.4) comparta las mismas piezas (número de factura, período,
// activación).
//
// Decisiones de diseño:
//  - El monto NUNCA viene del cliente: se lee de `plans` (DB, única
//    fuente de verdad) y se convierte a centavos enteros.
//  - La invoice se crea ANTES de cobrar con número DETERMINÍSTICO por
//    cuenta+período (fix A2): su UNIQUE(number) es el claim atómico del
//    período — dos checkouts concurrentes no pueden ambos cobrar, el
//    perdedor choca 23505 en el INSERT y aborta antes del gateway
//    (la reference del cobro es ese number, y Wompi además rechaza
//    referencias duplicadas con 422 — doble cinturón).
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
import type { GatewayCharge, PaymentGateway } from "./gateway";
import {
  checkoutAmountCop,
  isHybridSeatPlan,
  normalizeSeats,
  planSeatAllowance,
  type SeatPlan,
} from "./seats";
import {
  isBillingInterval,
  LIVE_SUBSCRIPTION_STATUSES,
  MAX_CHARGE_ATTEMPTS,
  type BillingInterval,
} from "./types";

const t = getT("Billing.checkoutErrors");

export class CheckoutError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CheckoutError";
    this.status = status;
  }
}

/** Extrae solo un código de error seguro del payload de Wompi (nunca
 *  el payload crudo, que puede traer emails/datos de la transacción). */
function gatewayErrorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const error = (payload as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)
    ? code
    : null;
}

/** Traduce errores de pasarela a CheckoutError con copy del catálogo. */
export function toCheckoutError(err: unknown): CheckoutError {
  if (err instanceof CheckoutError) return err;
  if (err instanceof WompiNotConfiguredError) {
    return new CheckoutError(503, err.message);
  }
  if (err instanceof WompiApiError) {
    console.error(
      "[checkout] error de la pasarela:",
      JSON.stringify({ status: err.status, code: gatewayErrorCode(err.payload) })
    );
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
  /** Asientos snapshoteados en la factura (107). */
  seats: number;
  /** Ciclo facturado (mensual/anual; 111). */
  billingInterval: BillingInterval;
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
  /** Asientos solicitados (solo Business híbrido; default included_seats). */
  seats?: number;
  /** Ciclo de facturación (default monthly por compatibilidad). */
  interval?: BillingInterval;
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
  seats: number | null;
  billing_interval?: string | null;
}

interface CheckoutPlanRow {
  id: string;
  name: string;
  price_cop_monthly: number;
  price_cop_yearly?: number | null;
  max_agents?: number | null;
  included_seats?: number | null;
  extra_seat_price_cop_monthly?: number | null;
  extra_seat_price_cop_yearly?: number | null;
  is_free?: boolean | null;
}

function toSeatPlan(row: CheckoutPlanRow): SeatPlan {
  return {
    maxAgents: row.max_agents ?? null,
    includedSeats: row.included_seats ?? row.max_agents ?? 1,
    extraSeatPriceCopMonthly: row.extra_seat_price_cop_monthly ?? null,
    extraSeatPriceCopYearly: row.extra_seat_price_cop_yearly ?? null,
    priceCopMonthly: row.price_cop_monthly,
    priceCopYearly: row.price_cop_yearly ?? null,
  };
}

/** Ocupación actual = miembros (perfiles) + invitaciones pendientes vigentes. */
async function getSeatOccupancy(
  db: SupabaseClient,
  accountId: string,
  now: Date,
): Promise<number> {
  const nowIso = now.toISOString();
  const [{ data: members, error: membersErr }, { data: invites, error: invitesErr }] =
    await Promise.all([
      db.from("profiles").select("user_id").eq("account_id", accountId),
      db
        .from("account_invitations")
        .select("id")
        .eq("account_id", accountId)
        .is("accepted_at", null)
        .gt("expires_at", nowIso),
    ]);
  if (membersErr || invitesErr) {
    console.error("[checkout] no se pudo calcular la ocupación de asientos:", {
      membersErr,
      invitesErr,
    });
    throw new CheckoutError(500, t("gatewayError"));
  }
  return (members ?? []).length + (invites ?? []).length;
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

/** +1 año calendario (mismo día/mes del año siguiente). */
export function plusOneYear(d: Date): Date {
  const out = new Date(d.getTime());
  out.setUTCFullYear(out.getUTCFullYear() + 1);
  return out;
}

/** +1 período del ciclo facturado (mes o año calendario). */
export function plusInterval(d: Date, interval: BillingInterval): Date {
  return interval === "yearly" ? plusOneYear(d) : plusOneMonth(d);
}

export function plusDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

function invoiceNumber(year: number, seq: number): string {
  return `SUB-${year}-${String(seq).padStart(6, "0")}`;
}

/**
 * Número determinístico del primer cobro (fix A2): cuenta + período.
 *
 * El UNIQUE(number) de 061 se convierte así en el CLAIM ATÓMICO del
 * período — el mismo patrón que el índice único de renovaciones: dos
 * checkouts concurrentes calculan el MISMO número, uno gana el INSERT
 * y el otro choca 23505 y aborta ANTES de cobrar. (Antes: secuencia
 * leída + retry random ante colisión = dos referencias distintas que
 * Wompi aceptaba ambas = doble cobro.)
 *
 * Formato distinto del secuencial `SUB-<año>-<seq>` a propósito:
 * `nextInvoiceNumber` (renovaciones) solo parsea números secuenciales.
 */
export function checkoutInvoiceNumber(
  accountId: string,
  periodStart: string,
): string {
  return `SUB-ACC-${accountId}-${periodStart.replace(/-/g, "")}`;
}

/** Próximo número secuencial del año para renovaciones (fix M2).
 *
 *  Determinístico y sin ventana truncada: filtra por prefijo
 *  `SUB-<año>-` (LIKE) y toma el MÁX por orden lexográfico de `number`
 *  — el padStart(6) garantiza que orden lexográfico == numérico. La
 *  versión anterior leía las 1000 más recientes por `created_at` y las
 *  parseaba: si un volumen alto de invoices de checkout (`SUB-ACC-…`,
 *  que no matchean el prefijo) llenaba la ventana, la renovación
 *  secuencial quedaba fuera y el número reiniciaba en 000001,
 *  colisionando con renovaciones históricas. */
export async function nextInvoiceNumber(
  db: SupabaseClient,
  now: Date,
): Promise<string> {
  const year = now.getUTCFullYear();
  const { data } = await db
    .from("billing_invoices")
    .select("number")
    .like("number", `SUB-${year}-%`)
    .order("number", { ascending: false })
    .limit(1)
    .maybeSingle();
  const last = (data as { number?: string | null } | null)?.number ?? null;
  const match = last ? /^SUB-(\d{4})-(\d{6})$/.exec(last) : null;
  const seq = match ? Number(match[2]) : 0;
  return invoiceNumber(year, seq + 1);
}

export function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return (
    e?.code === "23505" || /duplicate|unique/i.test(String(e?.message ?? ""))
  );
}

// ------------------------------------------------------------
// runCheckout
// ------------------------------------------------------------

/** FIX M4: anula las invoices `open` previas de la cuenta (cualquiera
 *  salvo `keepInvoiceId`) cuando un checkout crea una invoice fresca.
 *  FIX HIGH-2: solo las nacidas en CHECKOUT (`SUB-ACC-…` de
 *  checkoutInvoiceNumber). Las secuenciales `SUB-<año>-<seq>` del cron
 *  quedan fuera: si la sub está past_due con dunning en curso y el
 *  usuario prueba otra tarjeta, voidar la invoice de dunning la
 *  mata — y si el intento nuevo declina, el cron (A1) ve el período
 *  cerrado y la suscripción queda en stall para siempre. */
async function voidStaleOpenInvoices(
  db: SupabaseClient,
  accountId: string,
  keepInvoiceId: string,
): Promise<void> {
  const { data: staleRows, error } = await db
    .from("billing_invoices")
    .select("id")
    .eq("account_id", accountId)
    .eq("status", "open")
    .like("number", "SUB-ACC-%");
  if (error) {
    console.error("[checkout] no se pudieron listar invoices open previas:", error);
    return;
  }
  for (const row of (staleRows ?? []) as { id: unknown }[]) {
    const staleId = String(row.id);
    if (staleId === keepInvoiceId) continue;
    // FIX HIGH-1(b): UPDATE condicional (status='open' en el WHERE, no
    // read-then-act por id solo). Entre el SELECT de arriba y este
    // UPDATE, el webhook de Wompi puede acreditar un PSE pendiente y
    // marcar la invoice `paid`; el void incondicional la pisaba y el
    // cliente quedaba cobrado dos veces. Si 0 filas matchean, la
    // carrera la ganó el paid — no se toca.
    const { data: voided, error: voidError } = await db
      .from("billing_invoices")
      .update({
        status: "void",
        failure_code: "VOIDED: reemplazada por un checkout más reciente",
      })
      .eq("id", staleId)
      .eq("status", "open")
      .select("id");
    if (voidError) {
      console.error(
        `[checkout] no se pudo voidar la invoice huérfana ${staleId}:`,
        voidError,
      );
    } else if (!voided || voided.length === 0) {
      console.warn(
        `[checkout] la invoice ${staleId} cambió de estado antes del void (cobro acreditado en vuelo) — se deja intacta`,
      );
    }
  }
}

export async function runCheckout(
  args: RunCheckoutArgs,
): Promise<CheckoutResult> {
  const {
    db,
    gateway,
    accountId,
    planId,
    customerEmail,
    seats: requestedSeats,
    interval: requestedIntervalArg,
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
    const requestedInterval =
      requestedIntervalArg === undefined ? "monthly" : requestedIntervalArg;
    if (!isBillingInterval(requestedInterval)) {
      throw new CheckoutError(400, t("invalidInterval"));
    }

    // 0) Resume 3DS (fix C1): la única llave válida es una sesión
    //    propia del caller, pendiente y no expirada, persistida
    //    server-side (064). Se resuelve ANTES de tocar el gateway:
    //    sesión ajena/inexistente → 404 con cero llamadas.
    let session: CheckoutSessionRow | null = null;
    if (checkoutSessionId) {
      const { data: sessionRow } = await db
        .from("checkout_sessions")
        .select(
          "id, plan_id, payment_source_id, status, expires_at, seats, billing_interval",
        )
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
      .select(
        "id, name, price_cop_monthly, price_cop_yearly, max_agents, included_seats, extra_seat_price_cop_monthly, extra_seat_price_cop_yearly, is_free",
      )
      .eq("id", effectivePlanId)
      .eq("is_active", true)
      .maybeSingle();
    const plan = planRow as CheckoutPlanRow | null;
    if (!plan) {
      throw new CheckoutError(404, t("planNotFound"));
    }
    if (plan.is_free === true || plan.price_cop_monthly <= 0) {
      throw new CheckoutError(400, t("freePlanNoCheckout"));
    }
    const seatPlan = toSeatPlan(plan);

    // Asientos: en el resume manda la sesión server-side; para
    // Business híbrido se valida 2..100 y >= ocupación actual.
    const rawSeats = session ? session.seats : requestedSeats;
    const effectiveSeats = normalizeSeats(rawSeats, seatPlan);
    if (effectiveSeats === null) {
      throw new CheckoutError(400, t("invalidSeats"));
    }
    if (isHybridSeatPlan(seatPlan)) {
      const occupancy = await getSeatOccupancy(db, accountId, now);
      if (effectiveSeats < occupancy) {
        throw new CheckoutError(400, t("seatsBelowUsage", { used: occupancy }));
      }
    }
    const billingSeats = isHybridSeatPlan(seatPlan)
      ? effectiveSeats
      : planSeatAllowance(seatPlan);
    // En el resume manda el intervalo persistido en la sesión (igual que
    // plan y asientos); nunca el que el body mande en ese momento.
    const effectiveInterval: BillingInterval = session
      ? isBillingInterval(session.billing_interval)
        ? session.billing_interval
        : "monthly"
      : requestedInterval;
    const amountCop = checkoutAmountCop(
      seatPlan,
      effectiveSeats,
      effectiveInterval,
    );
    const amountInCents = amountCop * 100;

    // 2) Suscripción viva: si ya está `active` en un plan pago, no se
    //    doble-cobra. Una suscripción Free activa SÍ puede hacer upgrade
    //    a un plan pago (el cobro reemplaza el plan y abre período).
    const { data: subRow } = await db
      .from("subscriptions")
      .select("id, status, plan_id")
      .eq("account_id", accountId)
      .in("status", [...LIVE_SUBSCRIPTION_STATUSES])
      .maybeSingle();
    const liveSub = subRow as
      | { id: string; status: string; plan_id?: string | null }
      | null;
    if (liveSub?.status === "active") {
      let liveIsFree = false;
      if (liveSub.plan_id) {
        const { data: livePlanRow } = await db
          .from("plans")
          .select("is_free")
          .eq("id", liveSub.plan_id)
          .maybeSingle();
        liveIsFree =
          (livePlanRow as { is_free?: boolean | null } | null)?.is_free === true;
      }
      if (!liveIsFree) {
        throw new CheckoutError(409, t("alreadyActive"));
      }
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
          seats: effectiveSeats,
          billing_interval: effectiveInterval,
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

    // 4) Período facturado: +1 mes (mensual) o +1 año (anual).
    const periodStart = dateOnly(now);
    const periodEndDate = plusInterval(now, effectiveInterval);
    const periodEnd = dateOnly(periodEndDate);
    const dueDate = dateOnly(plusDays(now, 5));
    const periodStartIso = now.toISOString();
    const periodEndIso = periodEndDate.toISOString();

    // 5) Invoice ANTES del cobro — claim atómico del período (fix A2):
    //    número determinístico por cuenta+período; UNIQUE(number) de
    //    061 decide el ganador y el perdedor aborta ANTES de cobrar.
    const number = checkoutInvoiceNumber(accountId, periodStart);
    let reference = number;
    let invoice: Record<string, unknown> | null = null;
    const { data: inserted, error: insertError } = await db
      .from("billing_invoices")
      .insert({
        account_id: accountId,
        subscription_id: liveSub?.id ?? null,
        plan_id: effectivePlanId,
        number,
        amount_cop: amountCop,
        seats: billingSeats,
        billing_interval: effectiveInterval,
        status: "open",
        period_start: periodStart,
        period_end: periodEnd,
        due_date: dueDate,
        attempts: 1,
        last_attempt_at: now.toISOString(),
      })
      .select()
      .single();

    if (!insertError) {
      invoice = inserted as Record<string, unknown>;
      // FIX M4 (invoices open huérfanas): cada reintento con otra
      // tarjeta en un día distinto genera un período (y número) nuevos
      // → una invoice `open` fresca. Las anteriores quedan huérfanas
      // para siempre: el dunning del cron solo toma invoices con
      // period_start === dateOnly(current_period_end) y las nacidas en
      // checkout no matchean. Al crear la nueva, las `open` previas de
      // la cuenta se anulan (void): exactamente una invoice viva por
      // ciclo en /settings/billing. El retry same-day NO pasa por acá
      // (reusa la invoice existente con referencia -R<n>, nada que
      // voidar).
      await voidStaleOpenInvoices(db, accountId, String(invoice.id));
    } else if (!isUniqueViolation(insertError)) {
      console.error("[checkout] invoice insert falló:", insertError);
      throw new CheckoutError(500, t("gatewayError"));
    } else {
      // El número ya está tomado. Tres casos:
      //  a) intento anterior RECHAZADO (failure_code) → reintento
      //     legítimo: misma invoice, referencia con sufijo -R<n>
      //     (esquema del cron; Wompi rechaza referencias repetidas).
      //  b) checkout concurrente en curso o cobro PENDING (PSE) sin
      //     cerrar → 409, no se doble-cobra.
      //  c) paid / void / failed → ciclo cerrado → 409.
      const { data: existingRow } = await db
        .from("billing_invoices")
        .select(
          "id, number, amount_cop, seats, status, period_start, period_end, attempts, failure_code, gateway_transaction_id",
        )
        .eq("number", number)
        .maybeSingle();
      const existing = existingRow as Record<string, unknown> | null;
      const retryable =
        existing != null &&
        existing.status === "open" &&
        existing.failure_code != null;
      if (!existing || !retryable) {
        throw new CheckoutError(409, t("checkoutInProgress"));
      }
      const attempts = Number(existing.attempts ?? 1);
      // FIX L4: tope de reintentos del mismo ciclo. Reutiliza el tope del
      // cron de renovaciones (intento inicial + 3 reintentos = 4 cobros):
      // el checkout manual no puede gastar más intentos que el dunning
      // automático. Con el tope alcanzado se rechaza con un mensaje claro
      // en vez de cobrar de nuevo.
      if (attempts >= MAX_CHARGE_ATTEMPTS) {
        throw new CheckoutError(409, t("retryLimitReached"));
      }
      reference = `${number}-R${attempts + 1}`;
      // Claim atómico del reintento (fix R1b-2): el SELECT de arriba es
      // read-then-act — dos reintentos concurrentes leen el mismo estado
      // reintentable. El UPDATE condicional (status='open' AND attempts=
      // <leído>) con RETURNING decide UN solo ganador: el que incrementa
      // attempts; el perdedor no matchea ninguna fila y aborta SIN cobrar
      // (si no, ambos emitirían un gateway.charge con la misma referencia
      // -R<n>). Mismo patrón de claim atómico que el resto del repo.
      const { data: claimed, error: bumpError } = await db
        .from("billing_invoices")
        .update({
          plan_id: effectivePlanId,
          amount_cop: amountCop,
          seats: billingSeats,
          billing_interval: effectiveInterval,
          period_end: periodEnd,
          attempts: attempts + 1,
          last_attempt_at: now.toISOString(),
          failure_code: null,
        })
        .eq("id", existing.id)
        .eq("status", "open")
        .eq("attempts", attempts)
        .select("id");
      if (bumpError) {
        console.error("[checkout] update del reintento falló:", bumpError);
        throw new CheckoutError(500, t("gatewayError"));
      }
      if (!claimed || claimed.length === 0) {
        // Perdedor del claim: otro reintento ya tomó la invoice.
        throw new CheckoutError(409, t("checkoutInProgress"));
      }
      invoice = existing;
    }
    const invoiceId = String(invoice.id);
    const snapshot: InvoiceSnapshot = {
      id: invoiceId,
      number: String(invoice.number),
      amountCop,
      periodStart,
      periodEnd,
      seats: billingSeats,
      billingInterval: effectiveInterval,
    };

    // 6) Primer cobro (COF recurrente: habilita los 3RI del cron).
    let charge: GatewayCharge;
    try {
      charge = await gateway.charge({
        reference,
        amountInCents,
        customerEmail,
        sourceId: source.id,
        acceptanceToken,
        acceptPersonalAuth,
        recurrent: true,
        description: `Suscripción ${plan.name} — Chatteo`,
      });
    } catch (chargeErr) {
      // FIX M1: si el gateway LANZA (red/5xx/error no mapeado), la invoice
      // ya quedó insertada `open` SIN failure_code. Sin marcarla, un
      // reintento el mismo día choca 23505 → existing open con
      // failure_code null → !retryable → 409 eterno hasta que cambie
      // dateOnly(now) (self-DoS). Escribir failure_code la deja reintentable.
      console.error("[checkout] gateway.charge lanzó:", chargeErr);
      await db
        .from("billing_invoices")
        .update({
          failure_code: "GATEWAY_ERROR",
          last_attempt_at: now.toISOString(),
        })
        .eq("id", invoiceId);
      throw chargeErr;
    }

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
      const { error: paidError } = await db
        .from("billing_invoices")
        .update({
          status: "paid",
          paid_at: now.toISOString(),
          gateway_transaction_id: charge.id,
          failure_code: null,
        })
        .eq("id", invoiceId);
      if (paidError) {
        // FIX M3b: cobro aprobado pero no pudimos marcar paid. NO se
        // aborta — el dinero ya entró y la suscripción se activa abajo;
        // el webhook de Wompi cura la invoice por referencia (number).
        // Log de ALTA severidad obligatorio para el runbook de soporte.
        console.error(
          "[checkout][CRÍTICO] cobro aprobado pero el update invoice→paid falló; el webhook debe curar por number",
          { invoiceId, number, error: paidError },
        );
      }

      const subscriptionId = await activateSubscription({
        db,
        accountId,
        // El plan de la SESIÓN cuando hay resume (fix R1b-1): persistir
        // el planId del body activaría un plan distinto del cobrado.
        planId: effectivePlanId,
        seats: billingSeats,
        billingInterval: effectiveInterval,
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
  seats: number;
  billingInterval: BillingInterval;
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
    seats,
    billingInterval,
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
    seats,
    billing_interval: billingInterval,
    current_period_start: periodStartIso,
    current_period_end: periodEndIso,
    gateway_source_token: sourceId,
    gateway_customer_id: customerEmail,
    payment_provider: "wompi",
    cancel_at_period_end: false,
    pending_plan_id: null,
    pending_plan_at: null,
  };

  if (liveSubId) {
    const { error: updateError } = await db
      .from("subscriptions")
      .update(patch)
      .eq("id", liveSubId);
    if (updateError) {
      // FIX M3a: cobro aprobado + UPDATE fallido = invoice paid con la
      // suscripción sin activar (el cliente pagó y no tiene servicio).
      // Se anula la invoice y se surfacea 500. Red de contención: si el
      // evento transaction.updated llega, el webhook de Wompi todavía
      // puede curar la activación trabajando sobre la invoice.
      console.error(
        "[checkout] live subscription update falló — invoice a void:",
        updateError,
      );
      await db
        .from("billing_invoices")
        .update({
          status: "void",
          failure_code: "VOIDED: subscription update failed",
        })
        .eq("id", invoiceId);
      throw new CheckoutError(500, t("gatewayError"));
    }
    return liveSubId;
  }

  // Cuenta legacy sin fila de suscripción: crearla. El error del
  // INSERT SIEMPRE se chequea (fix A2): si otra fila viva apareció en
  // el medio, el índice único parcial (061) rechaza el INSERT — el
  // cobro ya salió, así que la invoice se anula (void) para no dejar
  // una paid huérfana sin suscripción, y se surfacea el conflicto.
  const { data: inserted, error } = await db
    .from("subscriptions")
    .insert({
      account_id: accountId,
      trial_ends_at: null,
      ...patch,
    })
    .select()
    .single();
  const newId = String((inserted as { id?: unknown } | null)?.id ?? "");
  if (error || !newId) {
    console.error(
      "[checkout] subscription insert falló — invoice a void:",
      error ?? "sin id",
    );
    await db
      .from("billing_invoices")
      .update({
        status: "void",
        failure_code: "VOIDED: subscription insert failed",
      })
      .eq("id", invoiceId);
    if (isUniqueViolation(error)) {
      throw new CheckoutError(409, t("alreadyActive"));
    }
    throw new CheckoutError(500, t("gatewayError"));
  }
  await db
    .from("billing_invoices")
    .update({ subscription_id: newId })
    .eq("id", invoiceId);
  return newId;
}
