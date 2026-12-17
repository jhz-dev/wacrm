// ============================================================
// Tipos del API REST de Wompi (docs.wompi.co, Colombia).
// Nombres de campos en snake_case como viajan por el cable; los
// mapeos a dominio (camelCase) viven en el cliente/gateway.
// ============================================================

/** `transaction.status` — estados finales + el transitorio. */
export type WompiTransactionStatus =
  | "APPROVED"
  | "DECLINED"
  | "VOIDED"
  | "ERROR"
  | "PENDING";

export interface WompiTransaction {
  id: string;
  reference: string;
  status: WompiTransactionStatus;
  status_message?: string | null;
  amount_in_cents: number;
  currency: string;
  customer_email?: string;
  payment_method_type?: string;
  payment_source_id?: number | string | null;
  created_at?: string;
  finalized_at?: string | null;
}

/** `payment_source.status` — PENDING mientras corre el desafío 3DS. */
export type WompiPaymentSourceStatus =
  | "CREATED"
  | "AVAILABLE"
  | "PENDING"
  | "PROCESSING"
  | "DECLINED"
  | "ERROR";

export interface WompiPaymentSource {
  id: number;
  type: string; // CARD | NEQUI | DAVIPLATA | BANCOLOMBIA_TRANSFER …
  status: WompiPaymentSourceStatus;
  token?: string;
  customer_email?: string;
  public_data?: {
    bin?: string;
    last_four?: string;
    exp_month?: string;
    exp_year?: string;
    card_holder?: string;
    type?: string;
  };
  /** Presente en fuentes 3DS: { is_three_ds, three_ds_url, … }. */
  extra?: Record<string, unknown> | null;
}

export interface WompiPaymentLink {
  id: string;
  name?: string;
  amount_in_cents?: number | null;
  currency?: string;
  single_use?: boolean;
}

/** Contrato de aceptación prefirmado (GET /merchants/{public_key}). */
export interface AcceptanceContract {
  /** TERMS_AND_CONDITIONS | PERSONAL_DATA_AUTH | END_USER_POLICY … */
  type: string;
  /** URL del PDF que el usuario debe poder leer antes de aceptar. */
  permalink: string;
  /** JWT que se envía en payment_sources / transactions. */
  acceptanceToken: string;
}

/** Envelope de un evento/webhook de Wompi (docs "Eventos"). */
export interface WompiEventSignature {
  /** Rutas (dot-path) sobre `data` cuyos VALORES se concatenan, en
   *  este orden, para calcular el checksum. Varían por evento: la doc
   *  prohíbe explícitamente asumirlas fijas. */
  properties: string[];
  /** SHA256 hex esperado. La doc lo muestra en mayúsculas y minúsculas
   *  según la página — comparar case-insensitive. */
  checksum: string;
}

export interface WompiEventEnvelope {
  event: string; // p.ej. 'transaction.updated'
  data: Record<string, unknown>;
  environment?: string; // 'test' | 'prod'
  signature: WompiEventSignature;
  /** UNIX (segundos o ms según el evento) — se concatena como string. */
  timestamp: number | string;
  sent_at?: string;
}
