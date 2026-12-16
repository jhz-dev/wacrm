// ============================================================
// dian/money.ts — integer-cent money arithmetic without floats.
//
// All monetary values are integer cents (COP) and quantities are
// millionths (micros); rates are basis points (1 bp = 0.01% => 1900
// for 19%). Arithmetic uses BigInt internally and never JS floats.
// Rounding is half-up (half away from zero) for deterministic DIAN
// totals.
// ============================================================

import { DianError } from "./types";

const DECIMAL_RE = /^[+-]?(?:\d+)(?:\.(\d*))?$/;

function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function toSafeNumber(value: bigint): number | null {
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    return null;
  }
  return Number(value);
}

function parseDecimalParts(
  value: unknown,
): { negative: boolean; digits: bigint; scale: number } | null {
  if (value === null || value === undefined) return null;
  let raw: string;
  if (typeof value === "string") raw = value.trim();
  else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    raw = String(value);
  } else return null;
  if (!raw) return null;
  const match = DECIMAL_RE.exec(raw);
  if (!match) return null;
  const negative = raw.startsWith("-");
  const unsigned = raw.replace(/^[+-]/, "");
  const [whole, frac = ""] = unsigned.split(".");
  const digits = BigInt(`${whole}${frac}` || "0");
  return { negative, digits, scale: frac.length };
}

/**
 * Exact scaling of a decimal string/number to `decimals` places using
 * BigInt, rounding half away from zero.
 */
function scaledInteger(value: unknown, decimals: number): bigint | null {
  const parsed = parseDecimalParts(value);
  if (!parsed) return null;
  const factor = BigInt(10) ** BigInt(parsed.scale);
  const base = BigInt(10) ** BigInt(decimals);
  let scaled = (parsed.digits * base) / factor;
  const remainder = (parsed.digits * base) % factor;
  if (remainder * BigInt(2) >= factor) scaled += BigInt(1);
  if (parsed.negative && scaled !== BigInt(0)) scaled = -scaled;
  return scaled;
}

export function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator === BigInt(0)) {
    throw new DianError("division_by_zero", "Cannot divide by zero");
  }
  const negative = (numerator < BigInt(0)) !== (denominator < BigInt(0));
  const absNum = numerator < BigInt(0) ? -numerator : numerator;
  const absDen = denominator < BigInt(0) ? -denominator : denominator;
  let quotient = absNum / absDen;
  const remainder = absNum % absDen;
  if (remainder * BigInt(2) >= absDen) quotient += BigInt(1);
  if (negative && quotient !== BigInt(0)) quotient = -quotient;
  return quotient;
}

/** Parse a decimal quantity like "2.5" into millionths (2_500_000). */
export function parseQuantityToMicros(value: unknown): number | null {
  const scaled = scaledInteger(value, 6);
  if (scaled === null) return null;
  return toSafeNumber(scaled);
}

/** Parse a decimal amount like "1234.50" into integer cents. */
export function parseDecimalToCents(value: unknown): number | null {
  const scaled = scaledInteger(value, 2);
  if (scaled === null) return null;
  return toSafeNumber(scaled);
}

/** Parse a percentage like "19", "5.5" into basis points (1900, 550). */
export function rateBpFromPercent(percent: unknown): number | null {
  const scaled = scaledInteger(percent, 2);
  if (scaled === null) return null;
  if (scaled < BigInt(0) || scaled > BigInt(10000)) return null;
  return toSafeNumber(scaled);
}

/**
 * grossCents = roundHalfUp(unitPriceCents * quantityMicros / 1_000_000)
 */
export function mulPriceQtyCents(
  unitPriceCents: number,
  quantityMicros: number,
): number | null {
  if (!isSafeNonNegativeInteger(unitPriceCents)) return null;
  if (!isSafeInteger(quantityMicros) || quantityMicros <= 0) return null;
  const result = roundHalfUpDiv(
    BigInt(unitPriceCents) * BigInt(quantityMicros),
    BigInt(1_000_000),
  );
  return toSafeNumber(result);
}

/**
 * taxCents = roundHalfUp(baseCents * rateBp / 10_000)
 */
export function calcTaxCents(
  baseCents: number,
  rateBp: number,
): number | null {
  if (!isSafeNonNegativeInteger(baseCents)) return null;
  if (!isSafeInteger(rateBp) || rateBp < 0 || rateBp > 10_000) return null;
  const result = roundHalfUpDiv(
    BigInt(baseCents) * BigInt(rateBp),
    BigInt(10_000),
  );
  return toSafeNumber(result);
}

/** Alias kept for the design naming. */
export const kcalcTaxCents = calcTaxCents;

export function sumCents(values: readonly number[]): number {
  let total = BigInt(0);
  for (const value of values) {
    if (!isSafeNonNegativeInteger(value)) {
      throw new DianError("invalid_amount", "Invalid integer cents amount");
    }
    total += BigInt(value);
  }
  const result = toSafeNumber(total);
  if (result === null) {
    throw new DianError("amount_overflow", "Amount exceeds safe integer range");
  }
  return result;
}

export function addCents(a: number, b: number): number {
  return sumCents([a, b]);
}

export function centsToDecimalString(cents: number): string {
  if (!isSafeNonNegativeInteger(cents)) {
    throw new DianError("invalid_amount", "Invalid integer cents amount");
  }
  const whole = Math.floor(cents / 100);
  const frac = (cents % 100).toString().padStart(2, "0");
  return `${whole}.${frac}`;
}

/** Format integer cents with Colombian grouping, e.g. "$ 1.234,56". */
export function formatCOP(cents: number): string {
  if (!isSafeNonNegativeInteger(cents)) {
    throw new DianError("invalid_amount", "Invalid integer cents amount");
  }
  const whole = Math.floor(cents / 100);
  const frac = (cents % 100).toString().padStart(2, "0");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `$ ${grouped},${frac}`;
}

export function isSafeCents(value: unknown): value is number {
  return isSafeNonNegativeInteger(value);
}
