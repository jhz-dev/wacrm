// ============================================================
// runAddonCheckout — compra one-time de un paquete de conversaciones
// IA (migración 094) con la pasarela de plataforma de Chatteo.
//
// Reglas duras (design 094):
//  - Precio/cantidad/nombre SIEMPRE desde DB (`ai_addon_packs` para
//    compra nueva; snapshot de la compra para resume 3DS). Nunca body.
//  - Elegibilidad: suscripción live active/trialing vigente + módulo
//    crm_ai + `plans.ai_conversations_mo NOT NULL`. Business/unlimited
//    o sin módulo → 409 addonNotApplicable; sin sub live → 409
//    subscriptionNotActive.
//  - Tarjeta tokenizada en el browser; el server sólo recibe `cardToken`.
//  - 3DS: fuente PENDING → se persiste purchase pending con
//    `payment_source_id` server-side y se devuelve `purchaseId`. El
//    resume valida purchase propio por (id, account_id), pending y
//    session_expires_at > now; jamás acepta un source id crudo.
//  - Invoice receipt con number `ADD-<purchaseId>` (misma cadena que
//    `gateway_reference`), `recurrent: false` (one-time).
//  - Approved: RPC `grant_ai_addon_purchase` (idempotent) sets
//    paid_at/expires_at = paid_at + 1 month + invoice paid. Pending:
//    invoice open, webhook closes. Declined/error: purchase failed +
//    invoice failed, retryable. Pending packs use a 1-month placeholder
//    expiry; the grant always resets it at payment time.
//  - NUNCA activa ni extiende la suscripción.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getT } from "@/lib/i18n/translate";
import { WompiApiError, WompiNotConfiguredError } from "@/lib/wompi/client";
import { checkAddonEligibility, isAiAddonPacksEnabled } from "./addons";
import { CheckoutError, dateOnly, isUniqueViolation, plusDays } from "./checkout";
import type { GatewayCharge, PaymentGateway } from "./gateway";

const t = getT("Billing.checkoutErrors");

export interface AddonPurchaseSnapshot {
  id: string;
  pack_id: string;
  quantity: number;
  amount_cop: number;
  period: string;
  expires_at: string;
  status: string;
  remaining: number;
  gateway_reference: string;
  gateway_transaction_id: string | null;
  invoice_id: string | null;
}

export type AddonCheckoutResult =
  | { status: "approved"; purchase: AddonPurchaseSnapshot }
  | {
      status: "pending";
      purchase: AddonPurchaseSnapshot;
      transactionId: string;
    }
  | {
      status: "three_ds_pending";
      purchaseId: string;
      threeDsUrl: string | null;
    }
  | {
      status: "declined";
      message: string;
      purchase: AddonPurchaseSnapshot | null;
    };

export interface RunAddonCheckoutArgs {
  /** Service-role DB (el ledger es SELECT-only para clientes). */
  db: SupabaseClient;
  gateway: PaymentGateway;
  accountId: string;
  /** Optional actor user id for account/user flag targeting. */
  userId?: string;
  /** Pack a comprar en una compra nueva. En resume se ignora: manda
   *  el `pack_id` persistido en la compra. */
  packId?: string;
  customerEmail: string;
  /** Token de tarjeta obtenido en el browser (compra nueva). */
  cardToken?: string;
  /** Id de una compra pending propia, para reanudar 3DS. */
  purchaseId?: string;
  acceptanceToken: string;
  acceptPersonalAuth: string;
  now?: Date;
}

interface PurchaseRow {
  id: string;
  account_id: string;
  pack_id: string;
  quantity: number;
  amount_cop: number;
  period: string;
  expires_at: string;
  status: string;
  remaining: number;
  payment_source_id: string | null;
  gateway_reference: string;
  gateway_transaction_id: string | null;
  invoice_id: string | null;
  session_expires_at: string | null;
}

interface PackRow {
  id: string;
  name: string;
  quantity: number;
  price_cop: number;
  is_active: boolean;
  metric: string;
}

const PURCHASE_COLUMNS =
  "id, account_id, pack_id, quantity, amount_cop, period, expires_at, status, remaining, payment_source_id, gateway_reference, gateway_transaction_id, invoice_id, session_expires_at";

const SESSION_TTL_MS = 60 * 60 * 1000;

function monthWindowFromNow(now: Date) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const periodStart = new Date(Date.UTC(year, month, 1));
  const nextStart = new Date(Date.UTC(year, month + 1, 1));
  return {
    period: dateOnly(periodStart),
    periodEnd: dateOnly(nextStart),
  };
}

function monthWindowFromPeriod(period: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
  if (!match) {
    const fallback = monthWindowFromNow(new Date());
    return { period, periodEnd: fallback.periodEnd };
  }
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const nextStart = new Date(Date.UTC(year, monthIndex + 1, 1));
  return {
    period,
    periodEnd: dateOnly(nextStart),
  };
}

/**
 * Add one calendar month in UTC with Postgres `interval '1 month'`
 * semantics: the day-of-month clamps to the last day of the target
 * month (Jan 31 12:00 + 1 month = Feb 28 12:00, not Mar 3). Mirrors the
 * SQL expiry set by `grant_ai_addon_purchase`.
 */
export function addOneMonthUtc(date: Date): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const targetYear = month === 11 ? year + 1 : year;
  const targetMonth = (month + 1) % 12;
  const lastTargetDay = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      Math.min(day, lastTargetDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

function toSnapshot(
  row: Pick<
    PurchaseRow,
    | "id"
    | "pack_id"
    | "quantity"
    | "amount_cop"
    | "period"
    | "expires_at"
    | "status"
    | "remaining"
    | "gateway_reference"
    | "gateway_transaction_id"
    | "invoice_id"
  >,
): AddonPurchaseSnapshot {
  return {
    id: row.id,
    pack_id: row.pack_id,
    quantity: Number(row.quantity),
    amount_cop: Number(row.amount_cop),
    period: row.period,
    expires_at: row.expires_at,
    status: row.status,
    remaining: Number(row.remaining),
    gateway_reference: row.gateway_reference,
    gateway_transaction_id: row.gateway_transaction_id ?? null,
    invoice_id: row.invoice_id ?? null,
  };
}

async function markPurchaseFailed(
  db: SupabaseClient,
  purchaseId: string,
  accountId: string,
  failureCode: string,
  gatewayTransactionId?: string | null,
): Promise<void> {
  const patch: Record<string, unknown> = {
    status: "failed",
    failure_code: failureCode,
  };
  if (gatewayTransactionId !== undefined) {
    patch.gateway_transaction_id = gatewayTransactionId;
  }
  const { error } = await db
    .from("ai_addon_purchases")
    .update(patch)
    .eq("id", purchaseId)
    .eq("account_id", accountId)
    .eq("status", "pending");
  if (error) {
    console.error(
      `[addon checkout] no se pudo marcar failed la compra ${purchaseId}:`,
      error.message,
    );
  }
}

/**
 * Busca un pending existente para account+pack. Si está vencido
 * (session_expires_at <= now) lo marca failed para liberar el índice
 * único parcial; si sigue vigente devuelve true (409 purchaseInProgress).
 */
async function hasActivePending(
  db: SupabaseClient,
  accountId: string,
  packId: string,
  now: Date,
): Promise<boolean> {
  const { data, error } = await db
    .from("ai_addon_purchases")
    .select("id, status, session_expires_at, invoice_id, payment_source_id")
    .eq("account_id", accountId)
    .eq("pack_id", packId)
    .eq("status", "pending");
  if (error) {
    console.error("[addon checkout] pending lookup failed:", error.message);
    return false;
  }
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  let active = false;
  for (const row of rows as Record<string, unknown>[]) {
    const id = typeof row.id === "string" ? row.id : null;
    if (!id) continue;
    const expiresAt =
      typeof row.session_expires_at === "string"
        ? row.session_expires_at
        : null;
    const expired =
      !expiresAt || new Date(expiresAt).getTime() <= now.getTime();
    // Solo se expira un pending 3DS abandonado (sin invoice ni cobro
    // iniciado). Un PSE pending (invoice ya creada) se conserva para
    // que el webhook lo concilie; nunca se libera a ciegas.
    const isAbandoned3ds = expired && row.invoice_id == null;
    if (isAbandoned3ds) {
      const { error: expireErr } = await db
        .from("ai_addon_purchases")
        .update({ status: "failed", failure_code: "SESSION_EXPIRED" })
        .eq("id", id)
        .eq("account_id", accountId)
        .eq("status", "pending");
      if (expireErr) {
        console.error(
          `[addon checkout] no se pudo expirar el pending ${id}:`,
          expireErr.message,
        );
      }
    } else {
      active = true;
    }
  }
  return active;
}

/**
 * Orquestación de la compra one-time. Lanza CheckoutError con status
 * HTTP; los errores de pasarela se mapean con WompiNotConfigured →
 * 503 y WompiApiError → 502.
 */
export async function runAddonCheckout(
  args: RunAddonCheckoutArgs,
): Promise<AddonCheckoutResult> {
  const {
    db,
    gateway,
    accountId,
    packId,
    customerEmail,
    cardToken,
    purchaseId,
    acceptanceToken,
    acceptPersonalAuth,
    now = new Date(),
  } = args;

  try {
    if (
      !(await isAiAddonPacksEnabled({
        accountId,
        ...(args.userId ? { userId: args.userId } : {}),
      }))
    ) {
      throw new CheckoutError(409, t("addonPacksDisabled"));
    }
    if (!acceptanceToken || !acceptPersonalAuth) {
      throw new CheckoutError(400, t("needAcceptance"));
    }
    if (!cardToken && !purchaseId) {
      throw new CheckoutError(400, t("needPaymentMethod"));
    }

    // 0) Resume 3DS: la única llave es una compra pending PROPIA y no
    //    vencida, con fuente persistida server-side. Se valida antes de
    //    llamar al gateway (purchase ajeno/vencido → 404, cero calls).
    let existing: PurchaseRow | null = null;
    if (purchaseId) {
      const { data: existingRow, error: existingErr } = await db
        .from("ai_addon_purchases")
        .select(PURCHASE_COLUMNS)
        .eq("id", purchaseId)
        .eq("account_id", accountId)
        .maybeSingle();
      if (existingErr) {
        console.error(
          "[addon checkout] purchase lookup failed:",
          existingErr.message,
        );
      }
      const row = (existingRow as PurchaseRow | null) ?? null;
      const notExpired =
        row?.session_expires_at != null &&
        new Date(row.session_expires_at).getTime() > now.getTime();
      if (
        !row ||
        row.status !== "pending" ||
        !notExpired ||
        !row.payment_source_id
      ) {
        throw new CheckoutError(404, t("purchaseNotFound"));
      }
      existing = row;
    }

    // 1) Elegibilidad (suscripción live + crm_ai + cupo finito).
    const eligibility = await checkAddonEligibility(db, accountId, now);
    if (!eligibility.eligible) {
      if (eligibility.reason === "no_live_subscription") {
        throw new CheckoutError(409, t("subscriptionNotActive"));
      }
      if (eligibility.reason === "packs_not_allowed") {
        throw new CheckoutError(409, t("addonNotAllowedForPlan"));
      }
      throw new CheckoutError(409, t("addonNotApplicable"));
    }
    const subscriptionId = eligibility.subscriptionId;

    // 2) Pack desde DB. En resume, los datos de cobro mandan desde la
    //    compra persistida (snapshot); el nombre se lee del catálogo.
    const effectivePackId = existing?.pack_id ?? (packId ?? "");
    let packName = effectivePackId;
    let effectiveQuantity: number;
    let amountCop: number;
    if (existing) {
      effectiveQuantity = Number(existing.quantity);
      amountCop = Number(existing.amount_cop);
      const { data: packRow } = await db
        .from("ai_addon_packs")
        .select("id, name")
        .eq("id", effectivePackId)
        .maybeSingle();
      const pack = packRow as { id?: unknown; name?: unknown } | null;
      if (pack && typeof pack.name === "string") packName = pack.name;
    } else {
      if (!effectivePackId) {
        throw new CheckoutError(404, t("packNotFound"));
      }
      const { data: packRow, error: packErr } = await db
        .from("ai_addon_packs")
        .select("id, name, quantity, price_cop, is_active, metric")
        .eq("id", effectivePackId)
        .eq("is_active", true)
        .maybeSingle();
      if (packErr) {
        console.error("[addon checkout] pack lookup failed:", packErr.message);
      }
      const pack = (packRow as PackRow | null) ?? null;
      if (!pack) {
        throw new CheckoutError(404, t("packNotFound"));
      }
      packName = pack.name;
      effectiveQuantity = Number(pack.quantity);
      amountCop = Number(pack.price_cop);
    }

    if (!Number.isFinite(effectiveQuantity) || effectiveQuantity <= 0) {
      throw new CheckoutError(404, t("packNotFound"));
    }
    if (!Number.isFinite(amountCop) || amountCop <= 0) {
      throw new CheckoutError(500, t("gatewayError"));
    }

    // 3) Purchase period (UTC calendar month, invoice receipt bounds)
    //    and 1-month expiry placeholder (grant resets at payment time).
    const window = existing
      ? monthWindowFromPeriod(existing.period)
      : monthWindowFromNow(now);
    const period = existing ? existing.period : window.period;
    const expiresAt = existing
      ? existing.expires_at
      : addOneMonthUtc(now).toISOString();
    const periodStart = period;
    const periodEnd = window.periodEnd;
    const dueDate = dateOnly(plusDays(now, 5));

    // 4) Compra nueva: un solo pending vigente por cuenta+pack.
    if (!existing) {
      const activePending = await hasActivePending(
        db,
        accountId,
        effectivePackId,
        now,
      );
      if (activePending) {
        throw new CheckoutError(409, t("purchaseInProgress"));
      }
    }

    const effectivePurchaseId = existing?.id ?? crypto.randomUUID();
    const gatewayReference = addonInvoiceNumber(effectivePurchaseId);

    // 5) Fuente de pago: resume usa SIEMPRE la persistida; nueva crea
    //    desde el token del browser. La tarjeta nunca toca el server.
    const source = existing
      ? await gateway.getSource(existing.payment_source_id as string)
      : await gateway.createSource({
          type: "CARD",
          token: cardToken as string,
          customerEmail,
          acceptanceToken,
          acceptPersonalAuth,
        });

    if (
      existing &&
      existing.payment_source_id &&
      String(source.id) !== existing.payment_source_id
    ) {
      console.error(
        "[addon checkout] resume con fuente distinta a la persistida:",
        existing.payment_source_id,
        source.id,
      );
      throw new CheckoutError(502, t("gatewayError"));
    }

    const sourceEmail = (source.customerEmail ?? "").trim().toLowerCase();
    if (sourceEmail && sourceEmail !== customerEmail.trim().toLowerCase()) {
      throw new CheckoutError(403, t("sourceEmailMismatch"));
    }

    // 3DS pendiente: persistir purchase pending con la fuente
    // server-side y devolver SOLO purchaseId (+ URL del desafío).
    if (source.status === "pending") {
      if (existing) {
        return {
          status: "three_ds_pending",
          purchaseId: existing.id,
          threeDsUrl: source.threeDsUrl ?? null,
        };
      }
      const { error: insertError } = await db
        .from("ai_addon_purchases")
        .insert({
          id: effectivePurchaseId,
          account_id: accountId,
          pack_id: effectivePackId,
          quantity: effectiveQuantity,
          amount_cop: amountCop,
          period,
          expires_at: expiresAt,
          status: "pending",
          remaining: 0,
          payment_source_id: source.id,
          gateway_reference: gatewayReference,
          invoice_id: null,
          attempts: 1,
          session_expires_at: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
        });
      if (insertError) {
        if (isUniqueViolation(insertError)) {
          throw new CheckoutError(409, t("purchaseInProgress"));
        }
        console.error("[addon checkout] no se pudo crear purchase:", insertError);
        throw new CheckoutError(500, t("gatewayError"));
      }
      return {
        status: "three_ds_pending",
        purchaseId: effectivePurchaseId,
        threeDsUrl: source.threeDsUrl ?? null,
      };
    }

    if (source.status !== "available") {
      if (existing) {
        await markPurchaseFailed(
          db,
          existing.id,
          accountId,
          `SOURCE_${source.status.toUpperCase()}`,
        );
      }
      throw new CheckoutError(402, t("cardRejected"));
    }

    // 6) Compra nueva disponible: insertar pending antes de factura y
    //    cobro (la referencia del gateway es gateway_reference).
    if (!existing) {
      const { error: insertError } = await db.from("ai_addon_purchases").insert({
        id: effectivePurchaseId,
        account_id: accountId,
        pack_id: effectivePackId,
        quantity: effectiveQuantity,
        amount_cop: amountCop,
        period,
        expires_at: expiresAt,
        status: "pending",
        remaining: 0,
        payment_source_id: null,
        gateway_reference: gatewayReference,
        invoice_id: null,
        attempts: 1,
        session_expires_at: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      });
      if (insertError) {
        if (isUniqueViolation(insertError)) {
          throw new CheckoutError(409, t("purchaseInProgress"));
        }
        console.error("[addon checkout] no se pudo crear purchase:", insertError);
        throw new CheckoutError(500, t("gatewayError"));
      }
    }

    // 7) Invoice receipt ADD-<purchaseId> ANTES de cobrar.
    const invoiceNumber = addonInvoiceNumber(effectivePurchaseId);
    const { data: invoiceRow, error: invoiceErr } = await db
      .from("billing_invoices")
      .insert({
        account_id: accountId,
        subscription_id: subscriptionId,
        number: invoiceNumber,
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
    const invoice = invoiceRow as { id?: unknown } | null;
    const invoiceId =
      invoice && typeof invoice.id === "string" ? invoice.id : null;
    if (invoiceErr || !invoiceId) {
      console.error("[addon checkout] invoice insert failed:", invoiceErr);
      await markPurchaseFailed(
        db,
        effectivePurchaseId,
        accountId,
        "INVOICE_CREATE_FAILED",
      );
      throw new CheckoutError(500, t("gatewayError"));
    }

    const { error: linkErr } = await db
      .from("ai_addon_purchases")
      .update({ invoice_id: invoiceId })
      .eq("id", effectivePurchaseId)
      .eq("account_id", accountId);
    if (linkErr) {
      console.error("[addon checkout] purchase invoice link failed:", linkErr);
      await markPurchaseFailed(
        db,
        effectivePurchaseId,
        accountId,
        "INVOICE_LINK_FAILED",
      );
      await db
        .from("billing_invoices")
        .update({
          status: "failed",
          failure_code: "INVOICE_LINK_FAILED",
        })
        .eq("id", invoiceId);
      throw new CheckoutError(500, t("gatewayError"));
    }

    const baseSnapshot: AddonPurchaseSnapshot = {
      id: effectivePurchaseId,
      pack_id: effectivePackId,
      quantity: effectiveQuantity,
      amount_cop: amountCop,
      period,
      expires_at: expiresAt,
      status: "pending",
      remaining: 0,
      gateway_reference: gatewayReference,
      gateway_transaction_id: null,
      invoice_id: invoiceId,
    };

    // 8) Cobro one-time (recurrent: false).
    let charge: GatewayCharge;
    try {
      charge = await gateway.charge({
        reference: gatewayReference,
        amountInCents: amountCop * 100,
        customerEmail,
        sourceId: source.id,
        acceptanceToken,
        acceptPersonalAuth,
        recurrent: false,
        description: packName,
      });
    } catch (chargeErr) {
      console.error(
        "[addon checkout] gateway.charge threw:",
        chargeErr instanceof Error ? chargeErr.message : "unknown",
      );
      await markPurchaseFailed(
        db,
        effectivePurchaseId,
        accountId,
        "GATEWAY_ERROR",
      );
      await db
        .from("billing_invoices")
        .update({
          status: "failed",
          failure_code: "GATEWAY_ERROR",
          last_attempt_at: now.toISOString(),
        })
        .eq("id", invoiceId);
      throw chargeErr;
    }

    if (charge.status === "approved") {
      const { data: granted, error: grantErr } = await db.rpc(
        "grant_ai_addon_purchase",
        {
          p_purchase_id: effectivePurchaseId,
          p_account_id: accountId,
          p_gateway_transaction_id: charge.id,
        },
      );
      if (grantErr) {
        console.error(
          `[addon checkout][CRÍTICO] grant_ai_addon_purchase falló para la compra ${effectivePurchaseId}:`,
          grantErr.message,
        );
      } else if (granted !== true) {
        console.error(
          `[addon checkout][CRÍTICO] grant_ai_addon_purchase devolvió false para la compra ${effectivePurchaseId} (pago aprobado; revisar si expiró o ya estaba pagada)`,
        );
      }

      const paidAt = now.toISOString();
      const { error: paidError } = await db
        .from("billing_invoices")
        .update({
          status: "paid",
          paid_at: paidAt,
          gateway_transaction_id: charge.id,
          failure_code: null,
        })
        .eq("id", invoiceId);
      if (paidError) {
        console.error(
          "[addon checkout][CRÍTICO] cobro aprobado pero invoice→paid falló; el webhook debe curar por gateway_reference",
          { purchaseId: effectivePurchaseId, invoiceId, error: paidError.message },
        );
      }

      // Read the real purchase state after the RPC so the response
      // returns the authoritative expires_at (paid_at + 1 month) and
      // replay races reflect DB truth.
      const { data: refreshed } = await db
        .from("ai_addon_purchases")
        .select(PURCHASE_COLUMNS)
        .eq("id", effectivePurchaseId)
        .eq("account_id", accountId)
        .maybeSingle();
      const freshRow = (refreshed as PurchaseRow | null) ?? null;

      if (granted === true) {
        return {
          status: "approved",
          purchase: freshRow
            ? toSnapshot(freshRow)
            : {
                ...baseSnapshot,
                expires_at: addOneMonthUtc(now).toISOString(),
                status: "paid",
                remaining: effectiveQuantity,
                gateway_transaction_id: charge.id,
              },
        };
      }

      return {
        status: "approved",
        purchase: freshRow
          ? toSnapshot(freshRow)
          : { ...baseSnapshot, gateway_transaction_id: charge.id },
      };
    }

    if (charge.status === "pending") {
      const { error: pendingErr } = await db
        .from("ai_addon_purchases")
        .update({ gateway_transaction_id: charge.id })
        .eq("id", effectivePurchaseId)
        .eq("account_id", accountId);
      if (pendingErr) {
        console.error(
          `[addon checkout] no se pudo guardar txn pending para ${effectivePurchaseId}:`,
          pendingErr.message,
        );
      }
      await db
        .from("billing_invoices")
        .update({ gateway_transaction_id: charge.id })
        .eq("id", invoiceId);
      return {
        status: "pending",
        purchase: { ...baseSnapshot, gateway_transaction_id: charge.id },
        transactionId: charge.id,
      };
    }

    // declined / voided / error
    const message = charge.statusMessage || t("cardRejected");
    const failureCode = `${charge.status.toUpperCase()}: ${message}`;
    const { error: failErr } = await db
      .from("ai_addon_purchases")
      .update({
        status: "failed",
        failure_code: failureCode,
        gateway_transaction_id: charge.id,
      })
      .eq("id", effectivePurchaseId)
      .eq("account_id", accountId);
    if (failErr) {
      console.error(
        `[addon checkout] no se pudo marcar failed la compra ${effectivePurchaseId}:`,
        failErr.message,
      );
    }
    await db
      .from("billing_invoices")
      .update({
        status: "failed",
        failure_code: failureCode,
        gateway_transaction_id: charge.id,
      })
      .eq("id", invoiceId);

    return {
      status: "declined",
      message: t("cardRejected"),
      purchase: {
        ...baseSnapshot,
        status: "failed",
        gateway_transaction_id: charge.id,
      },
    };
  } catch (err) {
    throw toAddonCheckoutError(err);
  }
}

/** Number de invoice / referencia de gateway del add-on: `ADD-<id>`. */
export function addonInvoiceNumber(purchaseId: string): string {
  return `ADD-${purchaseId}`;
}

function toAddonCheckoutError(err: unknown): CheckoutError {
  if (err instanceof CheckoutError) return err;
  if (err instanceof WompiNotConfiguredError) {
    return new CheckoutError(503, err.message);
  }
  if (err instanceof WompiApiError) {
    console.error("[addon checkout] error de la pasarela:", err.status);
    return new CheckoutError(502, t("gatewayError"));
  }
  throw err;
}
