// ============================================================
// runDailyBilling — la corrida diaria del cron de suscripciones
// (T3A.4). Wompi NO cobra solo las fuentes tokenizadas: cada cargo
// recurrente lo inicia el comercio (POST /transactions +
// payment_source_id, protocolo 3RI) — por eso este cron es
// obligatorio, no opcional (hallazgo verificado en docs, §1 plan).
//
// Pasos (plan T3A.4 + D9 confirmada 2026-12-10):
//   1. trials vencidos → past_due + notificación al owner
//   1b. trials por vencer → aviso preventivo D-3/D-1 al owner
//       (T5.2; type billing_trial_reminder de 072, dedupe por bucket
//       rodante de 20h — L1)
//   2. cancel_at_period_end vencidas → canceled (sin cobrar)
//   3. vencidas sin fuente tokenizada → past_due + notificación
//   4. vencidas con fuente → invoice del período nuevo + cobro 3RI
//   5. dunning: intento inicial en el vencimiento + 3 reintentos en
//      días 1/3/5; agotados → invoice failed + past_due + notificación
//
// Idempotencia (correr 2 veces el mismo día es seguro):
//   - la invoice del ciclo se busca antes de crearse (no duplica),
//   - `last_attempt_at` del mismo día bloquea un segundo cobro,
//   - la reference es única por intento (SUB-…-R<n>) y Wompi rechaza
//     referencias duplicadas con 422 — triple cinturón.
//
// Todo con service role (061: los clientes jamás escriben billing).
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getT } from "@/lib/i18n/translate";
import type { PaymentGateway } from "./gateway";
import {
  dateOnly,
  isUniqueViolation,
  nextInvoiceNumber,
  plusDays,
  plusInterval,
} from "./checkout";
import {
  billedSeatsFor,
  checkoutAmountCop,
  isHybridSeatPlan,
  type SeatPlan,
} from "./seats";
import { trialDaysLeft } from "./trial-banner";
import {
  DUNNING_OFFSET_DAYS,
  MAX_CHARGE_ATTEMPTS,
  normalizeBillingInterval,
} from "./types";

const t = getT("Billing.notifications");

// D9 (intento inicial + reintentos 1/3/5) y MAX_CHARGE_ATTEMPTS ahora
// viven en types.ts (fix L4: checkout los reusa para el tope de
// reintentos same-day). Se re-exportan acá para no romper los imports
// existentes desde renewals.
export { DUNNING_OFFSET_DAYS, MAX_CHARGE_ATTEMPTS };

/** T5.2: días restantes en los que el cron manda el aviso preventivo
 *  de fin de trial (D-3 y D-1, calculados con el mismo ceil de
 *  `trialDaysLeft` que usa el banner del dashboard). */
export const TRIAL_REMINDER_DAYS = [3, 1] as const;

/** L1: ventana rodante de dedupe de los avisos preventivos. El dedupe
 *  por día UTC (date_trunc/dateOnly) duplicaba cuando dos corridas
 *  caían a lado y lado de la medianoche UTC. 20h es mayor que
 *  cualquier separación de doble corrida same-day (incluyendo cruce
 *  de medianoche) y menor que la separación mínima entre dos avisos
 *  legítimos D-3→D-1 (~24h+: la ventana (2d,3d] y la (0d,1d] se
 *  solapan como mucho tras ~24h de corrida a corrida). */
export const TRIAL_REMINDER_DEDUPE_HOURS = 20;

const LIVE_FOR_RENEWAL = ["active", "past_due"] as const;

export interface RenewalReport {
  gatewayConfigured: boolean;
  trialsExpired: number;
  /** Avisos preventivos D-3/D-1 enviados en esta corrida (T5.2). */
  trialReminders: number;
  canceled: number;
  /** Downgrades programados a Free aplicados al vencer el período (107). */
  downgraded: number;
  renewalsApproved: number;
  pendingCharges: number;
  retries: number;
  exhausted: number;
  skippedNoSource: number;
}

interface SubRow {
  id: string;
  account_id: string;
  plan_id: string;
  status: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  gateway_source_token: string | null;
  gateway_customer_id: string | null;
  seats?: number | null;
  billing_interval?: string | null;
  pending_plan_id?: string | null;
  pending_plan_at?: string | null;
}

interface InvoiceRow {
  id: string;
  number: string;
  account_id: string;
  subscription_id: string | null;
  amount_cop: number;
  status: string;
  billing_interval?: string | null;
  period_start: string;
  period_end: string;
  attempts: number | null;
  last_attempt_at: string | null;
  gateway_transaction_id?: string | null;
}

interface PlanRow {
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

function toSeatPlan(row: PlanRow): SeatPlan {
  return {
    maxAgents: row.max_agents ?? null,
    includedSeats: row.included_seats ?? row.max_agents ?? 1,
    extraSeatPriceCopMonthly: row.extra_seat_price_cop_monthly ?? null,
    extraSeatPriceCopYearly: row.extra_seat_price_cop_yearly ?? null,
    priceCopMonthly: row.price_cop_monthly,
    priceCopYearly: row.price_cop_yearly ?? null,
  };
}

async function getPlanRow(
  db: SupabaseClient,
  planId: string,
): Promise<PlanRow | null> {
  const { data } = await db
    .from("plans")
    .select(
      "id, name, price_cop_monthly, price_cop_yearly, max_agents, included_seats, extra_seat_price_cop_monthly, extra_seat_price_cop_yearly, is_free",
    )
    .eq("id", planId)
    .maybeSingle();
  return (data as PlanRow | null) ?? null;
}

/** Aplica el downgrade programado (RPC service_role de 107). */
async function applyScheduledDowngrade(
  db: SupabaseClient,
  subscriptionId: string,
): Promise<void> {
  const { error } = await db.rpc("apply_scheduled_downgrade", {
    p_subscription_id: subscriptionId,
  });
  if (error) {
    throw new Error(
      `apply_scheduled_downgrade failed for ${subscriptionId}: ${error.message}`,
    );
  }
}

function isDowngradeDue(
  sub: Pick<SubRow, "pending_plan_id" | "pending_plan_at">,
  now: Date,
): boolean {
  if (!sub.pending_plan_id) return false;
  if (!sub.pending_plan_at) return true;
  return new Date(sub.pending_plan_at).getTime() <= now.getTime();
}

/** Notificación in-app al owner de la cuenta (mecanismo de 027; los
 *  tipos billing_* existen desde 063 y billing_trial_reminder desde
 *  072). Best-effort: nunca rompe la corrida. */
async function notifyOwner(
  db: SupabaseClient,
  accountId: string,
  type:
    | "billing_trial_ended"
    | "billing_trial_reminder"
    | "billing_payment_failed"
    | "billing_renewal_paid",
  title: string,
  body: string,
): Promise<void> {
  try {
    const { data: account } = await db
      .from("accounts")
      .select("owner_user_id")
      .eq("id", accountId)
      .maybeSingle();
    const ownerId = (account as { owner_user_id?: string } | null)
      ?.owner_user_id;
    if (!ownerId) return;
    await db.from("notifications").insert({
      account_id: accountId,
      user_id: ownerId,
      type,
      title,
      body,
    });
  } catch (err) {
    console.error("[renewals] notificación falló:", err);
  }
}

export async function runDailyBilling(
  db: SupabaseClient,
  gateway: PaymentGateway | null,
  now: Date = new Date(),
): Promise<RenewalReport> {
  const report: RenewalReport = {
    gatewayConfigured: gateway !== null,
    trialsExpired: 0,
    trialReminders: 0,
    canceled: 0,
    downgraded: 0,
    renewalsApproved: 0,
    pendingCharges: 0,
    retries: 0,
    exhausted: 0,
    skippedNoSource: 0,
  };
  const nowIso = now.toISOString();

  // ------------------------------------------------------------
  // 1) Trials vencidos → downgrade programado a Free o past_due
  //    (no hay tarjeta que cobrar).
  // ------------------------------------------------------------
  const { data: trialRows } = await db
    .from("subscriptions")
    .select("id, account_id, plan_id, pending_plan_id, pending_plan_at")
    .eq("status", "trialing")
    .lt("trial_ends_at", nowIso);

  // Ids recién expiradas: el paso 2 las excluye para no procesarlas de
  // nuevo como past_due en la misma corrida (sería doble notificación:
  // "trial terminado" + "no pudimos cobrar").
  const expiredTrialIds = new Set<string>();

  for (const row of (trialRows ?? []) as {
    id: string;
    account_id: string;
    plan_id: string;
    pending_plan_id?: string | null;
    pending_plan_at?: string | null;
  }[]) {
    const plan = await getPlanRow(db, row.plan_id);
    if (plan?.is_free === true) continue;
    if (isDowngradeDue(row, now)) {
      try {
        await applyScheduledDowngrade(db, row.id);
        expiredTrialIds.add(row.id);
        report.downgraded++;
      } catch (err) {
        console.error(
          `[renewals] downgrade programado falló para sub ${row.id}:`,
          err,
        );
      }
      continue;
    }
    await db
      .from("subscriptions")
      .update({ status: "past_due" })
      .eq("id", row.id);
    expiredTrialIds.add(row.id);
    await notifyOwner(
      db,
      row.account_id,
      "billing_trial_ended",
      t("trialEnded.title"),
      t("trialEnded.body", { plan: plan?.name ?? row.plan_id }),
    );
    report.trialsExpired++;
  }

  // ------------------------------------------------------------
  // 1b) Avisos preventivos de fin de trial (T5.2): D-3 y D-1 antes
  //     de trial_ends_at, in-app al owner. Ventana disjunta del paso
  //     1 (acá el trial aún NO venció: trial_ends_at > now).
  //     Idempotencia: dedupe por BUCKET rodante — si la cuenta ya
  //     tiene un billing_trial_reminder creado en las últimas
  //     TRIAL_REMINDER_DEDUPE_HOURS, no se duplica (L1: el bucket por
  //     día UTC duplicaba al cruzar medianoche). El dedupe es por
  //     type: un billing_trial_ended previo no cuenta como aviso
  //     preventivo. CONCURRENCIA: es check-then-insert sin unique que
  //     lo respalde (notifications no tiene clave natural por aviso);
  //     dos corridas SIMULTÁNEAS pueden colarse y dejar como mucho 2
  //     notificaciones idénticas el mismo día — acotado y aceptable
  //     (el cron corre una vez al día; un índice unique sobre
  //     date_trunc('day') no cerraría el cruce de medianoche, que es
  //     justo el bug que motiva el bucket).
  // ------------------------------------------------------------
  const reminderDedupeSince = new Date(
    now.getTime() - TRIAL_REMINDER_DEDUPE_HOURS * 3_600_000,
  ).toISOString();
  const { data: upcomingRows } = await db
    .from("subscriptions")
    .select("id, account_id, plan_id, trial_ends_at, pending_plan_id")
    .eq("status", "trialing")
    .gt("trial_ends_at", nowIso);

  for (const row of (upcomingRows ?? []) as {
    id: string;
    account_id: string;
    plan_id: string;
    trial_ends_at: string | null;
    pending_plan_id?: string | null;
  }[]) {
    // L2: try/catch POR FILA (patrón del loop 2-5): un error transitorio
    // del dedupe SELECT no aborta la corrida — sin él, las cuentas
    // siguientes perdían SU aviso para siempre (al día siguiente
    // daysLeft ya no está en {3,1}).
    try {
      if (!row.trial_ends_at) continue;
      if (row.pending_plan_id) continue; // ya agendó downgrade a Free
      const daysLeft = trialDaysLeft(row.trial_ends_at, now);
      if (!(TRIAL_REMINDER_DAYS as readonly number[]).includes(daysLeft)) {
        continue;
      }
      const plan = await getPlanRow(db, row.plan_id);
      if (plan?.is_free === true) continue;
      const { data: alreadyNotified } = await db
        .from("notifications")
        .select("id")
        .eq("account_id", row.account_id)
        .eq("type", "billing_trial_reminder")
        .gte("created_at", reminderDedupeSince);
      if ((alreadyNotified ?? []).length > 0) continue;
      await notifyOwner(
        db,
        row.account_id,
        "billing_trial_reminder",
        t("trialReminder.title"),
        t("trialReminder.body", {
          days: daysLeft,
          plan: plan?.name ?? row.plan_id,
        }),
      );
      report.trialReminders++;
    } catch (err) {
      console.error(
        `[renewals] aviso preventivo de trial falló para sub ${row.id}:`,
        err,
      );
    }
  }

  // ------------------------------------------------------------
  // 2-5) Suscripciones vencidas.
  // ------------------------------------------------------------
  const { data: dueRows } = await db
    .from("subscriptions")
    .select("*")
    .in("status", [...LIVE_FOR_RENEWAL])
    .lt("current_period_end", nowIso);
  const dueSubs = (dueRows ?? []) as SubRow[];
  if (dueSubs.length === 0) return report;

  // Contratos de aceptación frescos para los cobros del día (los
  // prefirmados de Wompi expiran; merchant-initiated igual los lleva).
  let acceptance: { acceptanceToken: string; acceptPersonalAuth: string } | null =
    null;
  if (gateway) {
    try {
      acceptance = await gateway.getAcceptance();
    } catch (err) {
      console.error("[renewals] no se pudieron obtener contratos:", err);
    }
  }

  for (const sub of dueSubs) {
    if (expiredTrialIds.has(sub.id)) continue; // ya procesada como trial
    try {
      // Downgrade programado al final del período: se aplica antes de
      // cobrar/renovar; pasa a Free sin cargo ni past_due.
      if (isDowngradeDue(sub, now)) {
        await applyScheduledDowngrade(db, sub.id);
        report.downgraded++;
        continue;
      }

      // Free es active rodante sin cobro: nunca generar invoice, dunning,
      // past_due ni notificaciones de pago.
      const subPlan = await getPlanRow(db, sub.plan_id);
      if (subPlan?.is_free === true) continue;
      const billingInterval = normalizeBillingInterval(sub.billing_interval);

      // 2) Cancelación programada al vencer el período.
      if (sub.cancel_at_period_end) {
        await db
          .from("subscriptions")
          .update({ status: "canceled" })
          .eq("id", sub.id);
        report.canceled++;
        continue;
      }

      // 3) Sin fuente tokenizada no hay cobro posible → past_due.
      if (!sub.gateway_source_token) {
        if (sub.status !== "past_due") {
          await db
            .from("subscriptions")
            .update({ status: "past_due" })
            .eq("id", sub.id);
        }
        const plan = await getPlanRow(db, sub.plan_id);
        await notifyOwner(
          db,
          sub.account_id,
          "billing_payment_failed",
          t("paymentFailed.title"),
          t("paymentFailed.body", { plan: plan?.name ?? sub.plan_id }),
        );
        report.skippedNoSource++;
        continue;
      }

      if (!gateway || !acceptance) continue; // sin pasarela: no se cobra ni penaliza

      // 4) Invoice del ciclo: reutilizar la abierta del período que
      //    empieza al vencer el actual, o crearla.
      const periodStartDate = dateOnly(new Date(sub.current_period_end));
      // FIX A1 (dunning infinito): la busca se hace por período en
      // CUALQUIER estado, no solo `open`. Antes, una sub past_due cuya
      // invoice del período ya estaba `failed` (dunning agotado) no
      // matcheaba el filtro status='open' → el cron creaba una invoice
      // NUEVA con attempts=0 y reiniciaba el ciclo de 4 cobros por día
      // para siempre. Ahora: open → se reutiliza (el dunning sigue);
      // paid → se cura la sub si quedó atrás (FIX MED-3); failed/void →
      // el período está cerrado, cero cobros y cero invoices nuevas (la
      // notificación de cierre ya se envió al agotar los intentos).
      // FIX LOW-4: el filtro arranca por account_id para montar en el
      // índice existente (idx_billing_invoices_account, 061); sin él,
      // subscription_id+period_start harían seq scan por suscripción.
      // La tenancy ya está garantizada (sub de la corrida), el filtro
      // es redundante en resultado y no en costo.
      const { data: periodRow } = await db
        .from("billing_invoices")
        .select("*")
        .eq("account_id", sub.account_id)
        .eq("subscription_id", sub.id)
        .eq("period_start", periodStartDate)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const periodInvoice = (periodRow as InvoiceRow | null) ?? null;
      if (periodInvoice && periodInvoice.status !== "open") {
        if (periodInvoice.status === "paid") {
          // FIX MED-3 (período paid sin reactivación): pago manual
          // marcado paid por un operador, o fallo transitorio del
          // UPDATE de la sub cuando la invoice pasó a paid. La sub
          // quedó past_due con el período PAGADO y nada la reactivaba:
          // el webhook early-returna en paid (capa 2 de idempotencia)
          // antes de activateSubscription, y A1 hacía continue ciego.
          // Curamos idempotentemente: active + períodos de la invoice,
          // cero cobros. Al avanzar current_period_end la sub deja de
          // estar vencida → esto corre una sola vez.
          await db
            .from("subscriptions")
            .update({
              status: "active",
              current_period_start: periodInvoice.period_start,
              current_period_end: periodInvoice.period_end,
              billing_interval: normalizeBillingInterval(
                periodInvoice.billing_interval ?? billingInterval,
              ),
            })
            .eq("id", sub.id);
        }
        continue; // FIX A1: período cerrado, no se renace el ciclo
      }
      let invoice = periodInvoice;

      if (!invoice) {
        const plan = await getPlanRow(db, sub.plan_id);
        if (!plan) {
          console.error(`[renewals] sub ${sub.id} con plan desconocido`);
          continue;
        }
        const periodEnd = dateOnly(
          plusInterval(new Date(sub.current_period_end), billingInterval),
        );
        const dueDate = dateOnly(
          plusDays(new Date(sub.current_period_end), 5),
        );
        const seatPlan = toSeatPlan(plan);
        const invoiceSeats = billedSeatsFor(seatPlan, sub.seats);
        const invoiceAmount = checkoutAmountCop(
          seatPlan,
          isHybridSeatPlan(seatPlan) ? invoiceSeats : 1,
          billingInterval,
        );
        // FIX M2: el número secuencial no es atómico — dos renovaciones
        // concurrentes (o una invoice manual) pueden calcular el mismo y
        // chocar contra UNIQUE(number). Chequeamos el error del INSERT:
        // si es 23505 reintentamos UNA vez con número fresco (re-escaneo);
        // cualquier otro error se loguea y aborta esta sub (no se salta
        // en silencio, que autoperpetuaba el hueco de numeración).
        for (let attempt = 0; attempt < 2 && !invoice; attempt++) {
          const { data: created, error } = await db
            .from("billing_invoices")
            .insert({
              account_id: sub.account_id,
              subscription_id: sub.id,
              plan_id: sub.plan_id,
              number: await nextInvoiceNumber(db, now),
              amount_cop: invoiceAmount,
              seats: Math.max(1, Math.floor(invoiceSeats)),
              billing_interval: billingInterval,
              status: "open",
              period_start: periodStartDate,
              period_end: periodEnd,
              due_date: dueDate,
              attempts: 0,
            })
            .select()
            .single();
          if (!error && created) {
            invoice = created as InvoiceRow;
            break;
          }
          if (!isUniqueViolation(error)) {
            console.error(
              `[renewals] sub ${sub.id}: error creando invoice del período:`,
              error,
            );
            break;
          }
          console.warn(
            `[renewals] sub ${sub.id}: colisión de número de invoice, reintentando`,
          );
        }
        if (!invoice) continue;
      }

      // 5) Guardas de intento: agotado, día del schedule (0/1/3/5) y
      //    doble corrida del mismo día.
      const attempts = Number(invoice.attempts ?? 0);
      if (attempts >= MAX_CHARGE_ATTEMPTS) continue;
      const allowedAt = plusDays(
        new Date(`${invoice.period_start}T00:00:00Z`),
        DUNNING_OFFSET_DAYS[attempts],
      );
      if (now < allowedAt) continue;
      if (
        invoice.last_attempt_at &&
        dateOnly(new Date(invoice.last_attempt_at)) === dateOnly(now)
      ) {
        continue; // ya se intentó hoy
      }

      const reference =
        attempts === 0
          ? invoice.number
          : `${invoice.number}-R${attempts + 1}`;
      const plan = await getPlanRow(db, sub.plan_id);
      const charge = await gateway.charge({
        reference,
        amountInCents: invoice.amount_cop * 100,
        customerEmail: sub.gateway_customer_id ?? "",
        sourceId: String(sub.gateway_source_token),
        acceptanceToken: acceptance.acceptanceToken,
        acceptPersonalAuth: acceptance.acceptPersonalAuth,
        recurrent: true,
        description: `Suscripción ${plan?.name ?? sub.plan_id} — Chatteo`,
      });
      const newAttempts = attempts + 1;

      if (charge.status === "approved") {
        await db
          .from("billing_invoices")
          .update({
            status: "paid",
            paid_at: now.toISOString(),
            gateway_transaction_id: charge.id,
            failure_code: null,
            attempts: newAttempts,
            last_attempt_at: now.toISOString(),
          })
          .eq("id", invoice.id);
        await db
          .from("subscriptions")
          .update({
            status: "active",
            current_period_start: invoice.period_start,
            current_period_end: invoice.period_end,
            billing_interval: normalizeBillingInterval(
              invoice.billing_interval ?? billingInterval,
            ),
          })
          .eq("id", sub.id);
        await notifyOwner(
          db,
          sub.account_id,
          "billing_renewal_paid",
          t("renewalPaid.title"),
          t("renewalPaid.body", {
            amount: invoice.amount_cop,
            plan: plan?.name ?? sub.plan_id,
            date: invoice.period_end,
          }),
        );
        report.renewalsApproved++;
        continue;
      }

      if (charge.status === "pending") {
        // Transferencia/PSE en curso: el webhook cierra el ciclo.
        await db
          .from("billing_invoices")
          .update({
            gateway_transaction_id: charge.id,
            attempts: newAttempts,
            last_attempt_at: now.toISOString(),
          })
          .eq("id", invoice.id);
        report.pendingCharges++;
        continue;
      }

      // declined / voided / error
      const failureCode = `${charge.status.toUpperCase()}: ${charge.statusMessage ?? ""}`.trim();
      const exhausted = newAttempts >= MAX_CHARGE_ATTEMPTS;
      await db
        .from("billing_invoices")
        .update({
          failure_code: failureCode,
          attempts: newAttempts,
          last_attempt_at: now.toISOString(),
          gateway_transaction_id: charge.id,
          ...(exhausted ? { status: "failed" } : {}),
        })
        .eq("id", invoice.id);
      if (exhausted) {
        await db
          .from("subscriptions")
          .update({ status: "past_due" })
          .eq("id", sub.id);
        await notifyOwner(
          db,
          sub.account_id,
          "billing_payment_failed",
          t("paymentFailed.title"),
          t("paymentFailed.body", { plan: plan?.name ?? sub.plan_id }),
        );
        report.exhausted++;
      } else {
        report.retries++;
      }
    } catch (err) {
      // Una suscripción rota no detiene la corrida de las demás.
      console.error(`[renewals] fallo procesando sub ${sub.id}:`, err);
    }
  }

  return report;
}
