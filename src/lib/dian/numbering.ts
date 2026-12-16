// ============================================================
// dian/numbering.ts — display helpers for provider-assigned numbers.
//
// Chatteo never assigns local consecutive numbers: the provider returns
// prefix/number on submission/acceptance. Drafts keep number NULL.
// ============================================================

import { isValidPrefix } from "./validation";

export function displayNumber(
  prefix: string | null | undefined,
  number: number | null | undefined,
): string | null {
  if (!prefix || typeof prefix !== "string") return null;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  return `${prefix.trim()}-${number}`;
}

export function validatePrefix(prefix: unknown): boolean {
  return isValidPrefix(prefix);
}

export function isValidNumberRange(from: unknown, to: unknown): boolean {
  return (
    typeof from === "number" &&
    Number.isSafeInteger(from) &&
    from > 0 &&
    typeof to === "number" &&
    Number.isSafeInteger(to) &&
    to > 0 &&
    to >= from
  );
}

export function normalizeInvoiceFileName(
  prefix: string | null | undefined,
  number: number | null | undefined,
): string {
  const display = displayNumber(prefix, number);
  if (!display) return "Factura.pdf";
  const safe = display.replace(/[^A-Za-z0-9._-]+/g, "_");
  return `Factura-${safe}.pdf`;
}
