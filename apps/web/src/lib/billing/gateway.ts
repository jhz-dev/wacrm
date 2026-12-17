// ============================================================
// PaymentGateway — abstracción multi-pasarela (D4: condición de
// arquitectura #1 de la decisión de pasarela).
//
// El checkout (T3A.3), el webhook (T3A.2) y el cron de renovaciones
// (T3A.4) dependen de esta interfaz neutral con estados normalizados
// en minúsculas, NO de WompiClient directamente. Así:
//   - los tests de billing mockean la interfaz (sin fetch), y
//   - si Mercado Pago entra como 2ª pasarela bajo los triggers de la
//     decisión (PSE recurrente top-3, tarifas +20%, aprobación <70%),
//     se agrega un adapter sin reescribir la lógica de suscripción.
//
// `subscriptions.payment_provider` (061) persiste qué pasarela cobró
// cada suscripción; `getPaymentGateway` resuelve la implementación.
// ============================================================

import {
  splitAcceptanceTokens,
  WompiClient,
  wompiConfigFromEnv,
  type AcceptanceContract,
  type CreatePaymentSourceInput,
  type CreateTransactionInput,
  type WompiPaymentSource,
  type WompiTransaction,
} from "@/lib/wompi/client";

export type GatewayChargeStatus =
  | "approved"
  | "pending"
  | "declined"
  | "voided"
  | "error";

export type GatewaySourceStatus = "available" | "pending" | "declined" | "error";

export interface GatewaySource {
  /** String siempre — la DB lo guarda en `gateway_source_token` (TEXT). */
  id: string;
  type: string;
  status: GatewaySourceStatus;
  /** URL del desafío 3DS cuando la fuente nace PENDING. */
  threeDsUrl?: string | null;
  lastFour?: string | null;
  /** Email con el que la fuente fue creada en el gateway. Defensa C1:
   *  el checkout lo valida contra el email del perfil que paga. */
  customerEmail?: string | null;
}

export interface GatewayCharge {
  id: string;
  reference: string;
  status: GatewayChargeStatus;
  statusMessage?: string | null;
  amountInCents: number;
  currency: string;
  /** Payload crudo del gateway — para `wompi_events` y diagnósticos. */
  raw?: unknown;
}

export interface GatewayAcceptance {
  acceptanceToken: string;
  acceptPersonalAuth: string;
  termsUrl: string;
  habeasDataUrl: string;
}

export interface PaymentGateway {
  readonly provider: string;
  /** Contratos de aceptación vigentes (términos + habeas data). */
  getAcceptance(): Promise<GatewayAcceptance>;
  /** Tokeniza una fuente ya tokenizada en el browser (tarjeta/Nequi). */
  createSource(input: {
    type: string;
    token: string;
    customerEmail: string;
    acceptanceToken: string;
    acceptPersonalAuth: string;
  }): Promise<GatewaySource>;
  /** Polling del desafío 3DS. */
  getSource(id: string): Promise<GatewaySource>;
  /** Cobro merchant-initiated (primer cargo y renovaciones 3RI/COF). */
  charge(input: {
    reference: string;
    amountInCents: number;
    customerEmail: string;
    sourceId: string;
    acceptanceToken: string;
    acceptPersonalAuth: string;
    recurrent?: boolean;
    description?: string;
  }): Promise<GatewayCharge>;
  getCharge(id: string): Promise<GatewayCharge>;
}

// ------------------------------------------------------------
// Adapter Wompi
// ------------------------------------------------------------

/** Superficie del cliente que el adapter necesita (structural typing:
 *  los tests inyectan fakes sin tocar la red). */
export interface WompiLike {
  getAcceptanceContracts(): Promise<AcceptanceContract[]>;
  createPaymentSource(input: CreatePaymentSourceInput): Promise<WompiPaymentSource>;
  getPaymentSource(id: number | string): Promise<WompiPaymentSource>;
  createTransaction(input: CreateTransactionInput): Promise<WompiTransaction>;
  getTransaction(id: string): Promise<WompiTransaction>;
}

// Fail-closed: un estado desconocido NUNCA mapea a aprobado.
const TXN_STATUS: Record<string, GatewayChargeStatus> = {
  APPROVED: "approved",
  PENDING: "pending",
  DECLINED: "declined",
  VOIDED: "voided",
  ERROR: "error",
};

const SOURCE_STATUS: Record<string, GatewaySourceStatus> = {
  AVAILABLE: "available",
  CREATED: "pending",
  PENDING: "pending",
  PROCESSING: "pending",
  DECLINED: "declined",
  ERROR: "error",
};

function normalizeSource(src: WompiPaymentSource): GatewaySource {
  const extra = (src.extra ?? {}) as Record<string, unknown>;
  return {
    id: String(src.id),
    type: src.type,
    status: SOURCE_STATUS[src.status] ?? "error",
    threeDsUrl:
      typeof extra.three_ds_url === "string" ? extra.three_ds_url : null,
    lastFour: src.public_data?.last_four ?? null,
    customerEmail: src.customer_email ?? null,
  };
}

function normalizeCharge(txn: WompiTransaction): GatewayCharge {
  return {
    id: String(txn.id),
    reference: txn.reference,
    status: TXN_STATUS[txn.status] ?? "error",
    statusMessage: txn.status_message ?? null,
    amountInCents: txn.amount_in_cents,
    currency: txn.currency,
    raw: txn,
  };
}

export function createWompiGateway(client: WompiLike): PaymentGateway {
  return {
    provider: "wompi",
    async getAcceptance() {
      return splitAcceptanceTokens(await client.getAcceptanceContracts());
    },
    async createSource(input) {
      return normalizeSource(await client.createPaymentSource(input));
    },
    async getSource(id) {
      return normalizeSource(await client.getPaymentSource(id));
    },
    async charge(input) {
      return normalizeCharge(
        await client.createTransaction({
          reference: input.reference,
          amountInCents: input.amountInCents,
          customerEmail: input.customerEmail,
          paymentSourceId: input.sourceId,
          acceptanceToken: input.acceptanceToken,
          acceptPersonalAuth: input.acceptPersonalAuth,
          recurrent: input.recurrent,
          paymentDescription: input.description,
        }),
      );
    },
    async getCharge(id) {
      return normalizeCharge(await client.getTransaction(id));
    },
  };
}

/**
 * Pasarela por defecto de Fase 1: Wompi (D4, 2026-12-10). Lanza
 * `WompiNotConfiguredError` si faltan claves — las rutas lo traducen
 * a 503 con mensaje en español.
 */
export function getPaymentGateway(
  env: Record<string, string | undefined> = process.env,
): PaymentGateway {
  return createWompiGateway(new WompiClient(wompiConfigFromEnv(env)));
}
