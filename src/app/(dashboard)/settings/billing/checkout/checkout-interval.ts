// ============================================================
// Helpers puros del checkout por intervalo (mensual/anual; 111).
// Extraídos de la página para testear el query param, el body del
// POST/resume 3DS y el intervalo mostrado en el resumen de éxito sin
// DOM. Client-safe: sin imports server-only.
// ============================================================

import type { BillingInterval } from "@/lib/billing/types";
import type { CheckoutResponse } from "./checkout-response";

/** Lee `?interval=yearly`; cualquier otro valor cae a monthly. */
export function resolveCheckoutInterval(
  raw: string | null | undefined,
): BillingInterval {
  return raw === "yearly" ? "yearly" : "monthly";
}

export interface CheckoutRequestBodyInput {
  planId: string;
  seats: number;
  interval: BillingInterval;
  cardToken?: string;
  checkoutSessionId?: string;
  acceptanceToken: string;
  acceptPersonalAuth: string;
}

/** Body de POST /api/billing/checkout (cobro inicial y resume 3DS). */
export function buildCheckoutRequestBody(
  input: CheckoutRequestBodyInput,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    planId: input.planId,
    seats: input.seats,
    interval: input.interval,
    acceptanceToken: input.acceptanceToken,
    acceptPersonalAuth: input.acceptPersonalAuth,
  };
  if (input.cardToken) body.cardToken = input.cardToken;
  if (input.checkoutSessionId) body.checkoutSessionId = input.checkoutSessionId;
  return body;
}

/** Intervalo facturado en la respuesta aprobada (autoridad del server). */
export function approvedInvoiceInterval(
  response: CheckoutResponse,
  fallback: BillingInterval,
): BillingInterval {
  const raw = response.invoice?.billingInterval;
  return raw === "monthly" || raw === "yearly" ? raw : fallback;
}
