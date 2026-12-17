// ============================================================
// WompiClient — fetch wrapper del API REST de Wompi Colombia.
//
// Endpoints que cubre (los que Fase 1 necesita):
//   GET  /merchants/{public_key}   → contratos de aceptación prefirmados
//   POST /payment_sources          → fuente tokenizada (tarjeta 3DS/COF)
//   GET  /payment_sources/{id}     → estado (polling del desafío 3DS)
//   POST /transactions             → cobro (primer cargo y 3RI recurrente)
//   GET  /transactions/{id}        → estado de un cobro
//   POST /payment_links            → link de pago (superficie de E3B)
//
// Reglas duras (plan §reglas + doc oficial):
//   - `amount_in_cents` SIEMPRE entero positivo — se valida ANTES de
//     tocar la red (un 422 INPUT_VALIDATION_ERROR por doble ×100 es el
//     error clásico de esta API).
//   - `currency` SIEMPRE 'COP' (única moneda soportada en Colombia).
//   - La firma de integridad viaja calculada (SHA256, ver signature.ts).
//   - `acceptance_token` + `accept_personal_auth` obligatorios en
//     payment_sources y transactions (habeas data, Ley 1581).
//   - La llave privada NUNCA sale del server; `getAcceptanceContracts`
//     es el único llamado con llave pública.
//
// Claves de entorno (nombres del plan, confirmados por Jonathan):
//   WOMPI_PRIVATE_KEY (prv_test_/prv_prod_)
//   WOMPI_PUBLIC_KEY  (pub_test_/pub_prod_)
//   WOMPI_INTEGRITY_KEY (…_integrity_… — secreto de integridad, es
//                        DISTINTO de las llaves; el plan no lo listaba,
//                        la doc oficial lo exige para firmar)
//   WOMPI_WEBHOOK_SECRET (…_events_… — solo lo usa el webhook, no este
//                        cliente)
//   WOMPI_ENV ('production' → production.wompi.co; default sandbox)
//   WOMPI_BASE_URL (override opcional)
// ============================================================

import { integritySignature } from "./signature";
import type {
  AcceptanceContract,
  WompiPaymentLink,
  WompiPaymentSource,
  WompiTransaction,
} from "./types";

export type {
  AcceptanceContract,
  WompiPaymentLink,
  WompiPaymentSource,
  WompiTransaction,
};

export const WOMPI_SANDBOX_BASE_URL = "https://sandbox.wompi.co/v1";
export const WOMPI_PRODUCTION_BASE_URL = "https://production.wompi.co/v1";

export interface WompiConfig {
  baseUrl: string;
  privateKey: string;
  publicKey: string;
  integrityKey: string;
}

/** Lanzado por `wompiConfigFromEnv` cuando faltan claves — las rutas lo
 *  traducen a un 503 "pasarela no configurada" en español. */
export class WompiNotConfiguredError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(
      `Wompi no configurado: faltan las variables ${missing.join(", ")}`,
    );
    this.name = "WompiNotConfiguredError";
    this.missing = missing;
  }
}

/** Error HTTP de la API, con status y payload crudo para diagnóstico. */
export class WompiApiError extends Error {
  readonly status: number;
  readonly payload: unknown;
  constructor(status: number, payload: unknown) {
    super(`Wompi API respondió ${status}`);
    this.name = "WompiApiError";
    this.status = status;
    this.payload = payload;
  }
}

type EnvLike = Record<string, string | undefined>;

export function wompiConfigFromEnv(env: EnvLike = process.env): WompiConfig {
  const privateKey = env.WOMPI_PRIVATE_KEY?.trim();
  const publicKey = env.WOMPI_PUBLIC_KEY?.trim();
  const integrityKey = env.WOMPI_INTEGRITY_KEY?.trim();

  const missing: string[] = [];
  if (!privateKey) missing.push("WOMPI_PRIVATE_KEY");
  if (!publicKey) missing.push("WOMPI_PUBLIC_KEY");
  if (!integrityKey) missing.push("WOMPI_INTEGRITY_KEY");
  if (missing.length > 0) throw new WompiNotConfiguredError(missing);

  const baseUrl =
    env.WOMPI_BASE_URL?.trim() ||
    (env.WOMPI_ENV === "production"
      ? WOMPI_PRODUCTION_BASE_URL
      : WOMPI_SANDBOX_BASE_URL);

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    privateKey: privateKey!,
    publicKey: publicKey!,
    integrityKey: integrityKey!,
  };
}

export function isWompiConfigured(env: EnvLike = process.env): boolean {
  try {
    wompiConfigFromEnv(env);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Factoría BYOA (M4/E3B) — el cliente se arma con las claves
// DESCIFRADAS de la cuenta (`getWompiSecrets`, byoa-config.ts), no
// con variables de entorno globales: cada cuenta conecta SU propia
// cuenta Wompi. `integrityKey` es opcional porque los links de pago
// NO llevan firma de integridad (solo `/transactions` la usa); quien
// cobre con tokenización la inyecta igual que antes.
// ------------------------------------------------------------

export interface WompiClientKeys {
  publicKey: string;
  privateKey: string;
  /** Opcional: solo /transactions firma con ella. Links de pago no. */
  integrityKey?: string;
}

export interface CreateWompiClientOptions {
  /** Override explícito de la base (tests, proxy). Gana sobre el env. */
  baseUrl?: string;
  /** Env para resolver WOMPI_BASE_URL / WOMPI_ENV. Default process.env. */
  env?: EnvLike;
}

export function createWompiClient(
  keys: WompiClientKeys,
  opts: CreateWompiClientOptions = {},
): WompiClient {
  const env = opts.env ?? process.env;
  const baseUrl =
    opts.baseUrl?.trim() ||
    env.WOMPI_BASE_URL?.trim() ||
    (env.WOMPI_ENV === "production"
      ? WOMPI_PRODUCTION_BASE_URL
      : WOMPI_SANDBOX_BASE_URL);
  return new WompiClient({
    baseUrl: baseUrl.replace(/\/+$/, ""),
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    integrityKey: keys.integrityKey ?? "",
  });
}

/** Base default de la URL compartible de un link de pago (docs Wompi,
 *  "Paso 2 — Comparte el link"): la respuesta de POST /payment_links NO
 *  incluye la URL; se construye con el `id` del link. Override por
 *  env `WOMPI_LINK_SHARE_BASE_URL` (p. ej. dominios de checkout
 *  whitelabel o cambios de la pasarela) sin tocar código. */
export const WOMPI_LINK_SHARE_BASE_URL = "https://checkout.wompi.co/l";

export function paymentLinkUrl(
  linkId: string,
  opts: { env?: EnvLike } = {},
): string {
  const env = opts.env ?? process.env;
  const base = (env.WOMPI_LINK_SHARE_BASE_URL?.trim() || WOMPI_LINK_SHARE_BASE_URL)
    .replace(/\/+$/, "");
  return `${base}/${encodeURIComponent(linkId)}`;
}

// ------------------------------------------------------------
// Inputs de dominio (camelCase) → el cliente traduce a snake_case.
// ------------------------------------------------------------

export interface CreateTransactionInput {
  /** Única por transacción — Wompi rechaza duplicadas con 422. Esa es
   *  nuestra idempotencia de cobro (referencia única por invoice). */
  reference: string;
  amountInCents: number;
  customerEmail: string;
  /** Cobro a una fuente tokenizada (3RI/COF). */
  paymentSourceId?: number | string;
  /** Para cargos directos con token: { type: 'CARD', token, installments }. */
  paymentMethod?: Record<string, unknown>;
  acceptanceToken: string;
  acceptPersonalAuth: string;
  /** COF Visa/MC vía RBM — sube la aprobación de cobros recurrentes.
   *  ⚠ posición exacta en el body pendiente de confirmar en el spike
   *  T3A.3 contra sandbox (la doc lo describe sin ejemplo completo). */
  recurrent?: boolean;
  paymentDescription?: string;
  redirectUrl?: string;
  ip?: string;
  expirationTime?: string;
}

export interface CreatePaymentSourceInput {
  type: string; // 'CARD' | 'NEQUI' | 'DAVIPLATA' | 'BANCOLOMBIA_TRANSFER'
  token: string;
  customerEmail: string;
  acceptanceToken: string;
  acceptPersonalAuth: string;
  paymentDescription?: string;
}

export interface CreatePaymentLinkInput {
  name: string;
  description: string;
  singleUse: boolean;
  /** Omitir para links de monto abierto (el pagador decide). */
  amountInCents?: number;
  collectShipping?: boolean;
  sku?: string;
  redirectUrl?: string;
  expiresAt?: string;
}

function assertIntegerCents(amountInCents: number): void {
  if (!Number.isInteger(amountInCents) || amountInCents <= 0) {
    throw new Error(
      `amount_in_cents debe ser un entero positivo en centavos COP (recibido: ${amountInCents})`,
    );
  }
}

function assertAcceptance(
  acceptanceToken: string | undefined,
  acceptPersonalAuth: string | undefined,
): void {
  if (!acceptanceToken) {
    throw new Error("acceptance_token es obligatorio (términos y condiciones)");
  }
  if (!acceptPersonalAuth) {
    throw new Error(
      "accept_personal_auth es obligatorio en Colombia (autorización de datos personales / habeas data)",
    );
  }
}

/** Deadline por request al gateway (J2 FIX 2a). Default 15s — Wompi
 *  responde en <2s sano; 15s es holgado para sandbox lento y corta a
 *  tiempo un cuelgue antes de congelar el turno del bot (que corre
 *  dentro del after() del webhook). Override: env `WOMPI_TIMEOUT_MS`. */
const DEFAULT_WOMPI_TIMEOUT_MS = 15_000;

export function wompiTimeoutMs(env: EnvLike = process.env): number {
  const raw = Number(env.WOMPI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WOMPI_TIMEOUT_MS;
}

export class WompiClient {
  constructor(private readonly cfg: WompiConfig) {}

  private async request<T>(
    path: string,
    opts: {
      method?: "GET" | "POST" | "PATCH";
      body?: unknown;
      auth?: "private" | "public";
    } = {},
  ): Promise<T> {
    const { method = "GET", body, auth = "private" } = opts;
    const key = auth === "private" ? this.cfg.privateKey : this.cfg.publicKey;
    // J2 FIX 2a: toda request al gateway lleva deadline. Un Wompi
    // colgado congelaba el turno (suscripción o tool de IA BYOA) sin
    // cota; el abort se traduce a WompiApiError(408) — el mismo error
    // manejado que un rechazo HTTP, así createCollectionLink lo mapea
    // a gateway_error y la tool a un result ES, nunca a un crash.
    const timeoutMs = wompiTimeoutMs();
    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (
        (err instanceof DOMException || err instanceof Error) &&
        err.name === "TimeoutError"
      ) {
        throw new WompiApiError(408, {
          error: `Wompi no respondió en ${timeoutMs}ms (timeout)`,
        });
      }
      throw err;
    }
    const payload = (await res.json().catch(() => null)) as T | null;
    if (!res.ok) {
      throw new WompiApiError(res.status, payload);
    }
    return payload as T;
  }

  /** Contratos de aceptación prefirmados (única llamada con llave pública). */
  async getAcceptanceContracts(): Promise<AcceptanceContract[]> {
    const payload = await this.request<{ data?: Record<string, unknown> }>(
      `/merchants/${encodeURIComponent(this.cfg.publicKey)}`,
      { auth: "public" },
    );
    const data = (payload?.data ?? {}) as Record<string, unknown>;
    const presigned = (data.presigned_acceptance ?? {}) as Record<string, unknown>;
    const contracts = (presigned.contracts ?? []) as Record<string, unknown>[];
    return contracts.map((c) => ({
      type: String(c.type ?? ""),
      permalink: String(c.permalink ?? ""),
      acceptanceToken: String(c.acceptance_token ?? c.token ?? ""),
    }));
  }

  async createPaymentSource(
    input: CreatePaymentSourceInput,
  ): Promise<WompiPaymentSource> {
    assertAcceptance(input.acceptanceToken, input.acceptPersonalAuth);
    const body: Record<string, unknown> = {
      type: input.type,
      token: input.token,
      customer_email: input.customerEmail,
      acceptance_token: input.acceptanceToken,
      accept_personal_auth: input.acceptPersonalAuth,
    };
    if (input.paymentDescription) {
      body.payment_description = input.paymentDescription;
    }
    const payload = await this.request<{ data: WompiPaymentSource }>(
      "/payment_sources",
      { method: "POST", body },
    );
    return payload.data;
  }

  async getPaymentSource(
    id: number | string,
  ): Promise<WompiPaymentSource> {
    const payload = await this.request<{ data: WompiPaymentSource }>(
      `/payment_sources/${encodeURIComponent(String(id))}`,
    );
    return payload.data;
  }

  async createTransaction(
    input: CreateTransactionInput,
  ): Promise<WompiTransaction> {
    assertAcceptance(input.acceptanceToken, input.acceptPersonalAuth);
    assertIntegerCents(input.amountInCents);

    const body: Record<string, unknown> = {
      amount_in_cents: input.amountInCents,
      currency: "COP",
      customer_email: input.customerEmail,
      reference: input.reference,
      signature: integritySignature({
        reference: input.reference,
        amountInCents: input.amountInCents,
        currency: "COP",
        expirationTime: input.expirationTime,
        integrityKey: this.cfg.integrityKey,
      }),
      acceptance_token: input.acceptanceToken,
      accept_personal_auth: input.acceptPersonalAuth,
    };
    if (input.paymentSourceId != null) {
      body.payment_source_id = input.paymentSourceId;
    }
    if (input.paymentMethod) body.payment_method = input.paymentMethod;
    if (input.recurrent) body.recurrent = true;
    if (input.paymentDescription) {
      body.payment_description = input.paymentDescription;
    }
    if (input.redirectUrl) body.redirect_url = input.redirectUrl;
    if (input.ip) body.ip = input.ip;
    if (input.expirationTime) body.expiration_time = input.expirationTime;

    const payload = await this.request<{ data: WompiTransaction }>(
      "/transactions",
      { method: "POST", body },
    );
    return payload.data;
  }

  async getTransaction(id: string): Promise<WompiTransaction> {
    const payload = await this.request<{ data: WompiTransaction }>(
      `/transactions/${encodeURIComponent(id)}`,
    );
    return payload.data;
  }

  /** Listado de links de pago (solo lectura). Con `limit=1` es el ping
   *  mínimo autenticado con llave privada: verifica credenciales BYOA
   *  sin crear nada en la cuenta del cliente. */
  async listPaymentLinks(limit = 10): Promise<WompiPaymentLink[]> {
    // No finito (NaN/±Infinity) → default; finito → clamp [1, 100].
    // Nunca llega basura a la URL.
    const bounded = Number.isFinite(limit)
      ? Math.max(1, Math.min(100, Math.floor(limit)))
      : 10;
    const payload = await this.request<{ data?: WompiPaymentLink[] }>(
      `/payment_links?limit=${bounded}`,
    );
    return payload?.data ?? [];
  }

  /** Links de pago — superficie usada por M4/E3B (BYOA). */
  async createPaymentLink(
    input: CreatePaymentLinkInput,
  ): Promise<WompiPaymentLink> {
    if (input.amountInCents != null) assertIntegerCents(input.amountInCents);
    const body: Record<string, unknown> = {
      name: input.name,
      description: input.description,
      single_use: input.singleUse,
      collect_shipping: input.collectShipping ?? false,
      currency: "COP",
    };
    if (input.amountInCents != null) {
      body.amount_in_cents = input.amountInCents;
    }
    if (input.sku) body.sku = input.sku;
    if (input.redirectUrl) body.redirect_url = input.redirectUrl;
    if (input.expiresAt) body.expires_at = input.expiresAt;
    const payload = await this.request<{ data: WompiPaymentLink }>(
      "/payment_links",
      { method: "POST", body },
    );
    return payload.data;
  }
}

// ------------------------------------------------------------
// Contratos de aceptación — helper del flujo de checkout.
// ------------------------------------------------------------

export interface SplitAcceptance {
  acceptanceToken: string;
  acceptPersonalAuth: string;
  termsUrl: string;
  habeasDataUrl: string;
}

/**
 * Separa los contratos prefirmados en los dos tokens obligatorios.
 * Lanza si Wompi no devuelve alguno: sin habeas data no se puede
 * crear ni la fuente ni la transacción (rechazo 400 de la API).
 */
export function splitAcceptanceTokens(
  contracts: AcceptanceContract[],
): SplitAcceptance {
  const terms = contracts.find(
    (c) => c.type === "TERMS_AND_CONDITIONS" || c.type === "END_USER_POLICY",
  );
  const habeas = contracts.find((c) => c.type === "PERSONAL_DATA_AUTH");
  if (!terms?.acceptanceToken) {
    throw new Error(
      "Wompi no devolvió el token de aceptación de términos y condiciones",
    );
  }
  if (!habeas?.acceptanceToken) {
    throw new Error(
      "Wompi no devolvió el token de autorización de tratamiento de datos personales (habeas data)",
    );
  }
  return {
    acceptanceToken: terms.acceptanceToken,
    acceptPersonalAuth: habeas.acceptanceToken,
    termsUrl: terms.permalink,
    habeasDataUrl: habeas.permalink,
  };
}
