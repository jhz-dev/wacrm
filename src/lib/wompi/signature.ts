// ============================================================
// Firmas Wompi — los DOS hashes de la integración (docs.wompi.co):
//
//  1. Firma de integridad de transacción: SHA256 plano (NO HMAC) de
//     "<reference><amount_in_cents><currency>[<expiration_time>]<integrity_secret>".
//     El secreto de integridad (WOMPI_INTEGRITY_KEY, p.ej.
//     "prv/prod_integrity_…") es DISTINTO de las llaves pública/privada.
//
//  2. Checksum de eventos (webhooks): SHA256 de la concatenación de
//     los valores que apuntan `signature.properties` (resueltos sobre
//     `data`, en el orden del arreglo), + `timestamp` + secreto de
//     eventos (WOMPI_WEBHOOK_SECRET, "…_events_…"). Llega en el body
//     (`signature.checksum`) y en el header `X-Event-Checksum`.
//
// Vectores oficiales fijados en signature.test.ts (verificados
// computacionalmente contra la doc el 2026-12-10).
// ============================================================

import { createHash, timingSafeEqual } from "node:crypto";

import type { WompiEventEnvelope } from "./types";

export type { WompiEventEnvelope, WompiEventSignature } from "./types";

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export interface IntegritySignatureInput {
  reference: string;
  /** CENTAVOS enteros (precio COP × 100). Nunca pesos con decimales. */
  amountInCents: number;
  /** Único valor soportado hoy por Wompi Colombia. Default 'COP'. */
  currency?: string;
  /** Solo si la transacción lleva `expiration_time` (mismo string). */
  expirationTime?: string;
  integrityKey: string;
}

/**
 * Firma de integridad para `POST /v1/transactions` (y checkout web).
 * Lanza ante monto no entero/positivo o referencia vacía: preferimos
 * fallar acá antes que recibir un 422 INPUT_VALIDATION_ERROR de Wompi.
 */
export function integritySignature(input: IntegritySignatureInput): string {
  const currency = input.currency ?? "COP";
  if (
    !Number.isInteger(input.amountInCents) ||
    input.amountInCents <= 0
  ) {
    throw new Error(
      `amount_in_cents debe ser un entero positivo en centavos COP (recibido: ${input.amountInCents})`,
    );
  }
  if (!input.reference) {
    throw new Error("reference es obligatoria para firmar la transacción");
  }
  const expiration = input.expirationTime ?? "";
  return sha256Hex(
    `${input.reference}${input.amountInCents}${currency}${expiration}${input.integrityKey}`,
  );
}

/** Resuelve un dot-path ('transaction.id') sobre el objeto `data`. */
function resolvePath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * Checksum SHA256 de un evento, reconstruido desde el propio envelope
 * (properties + timestamp + secreto). Los properties SE LEEN del
 * evento — la doc oficial prohíbe asumirlos fijos.
 *
 * Devuelve null si falta alguna propiedad apuntada (evento malformado
 * o de un schema que no conocemos): el caller debe rechazarlo.
 */
export function eventChecksum(
  event: WompiEventEnvelope,
  secret: string,
): string | null {
  const parts: string[] = [];
  for (const path of event.signature.properties) {
    const value = resolvePath(event.data, path);
    if (value === undefined || value === null) return null;
    parts.push(String(value));
  }
  return sha256Hex(`${parts.join("")}${String(event.timestamp)}${secret}`);
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isEnvelope(value: unknown): value is WompiEventEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<WompiEventEnvelope>;
  return (
    typeof v.event === "string" &&
    !!v.data &&
    typeof v.data === "object" &&
    !!v.signature &&
    Array.isArray(v.signature.properties) &&
    typeof v.signature.checksum === "string" &&
    (typeof v.timestamp === "number" || typeof v.timestamp === "string")
  );
}

/**
 * Verificación completa de un webhook:
 *  - envelope bien formado,
 *  - checksum recalculado == `signature.checksum` del body,
 *  - y si llegó el header `X-Event-Checksum`, también debe coincidir.
 *
 * Comparación en tiempo constante y case-insensitive (la doc muestra
 * el hex en mayúsculas). NUNCA lanza: cualquier anomalía → false.
 */
export function verifyEventSignature(
  event: unknown,
  secret: string,
  headerChecksum?: string | null,
): boolean {
  try {
    if (!isEnvelope(event) || !secret) return false;
    const computed = eventChecksum(event, secret);
    if (computed === null) return false;
    if (!safeEqualHex(computed, event.signature.checksum)) return false;
    if (headerChecksum != null && headerChecksum !== "") {
      if (!safeEqualHex(computed, headerChecksum)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
