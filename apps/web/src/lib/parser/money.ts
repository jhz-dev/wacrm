// ============================================================
// parser/money.ts — decimal/money arithmetic without floats.
//
// All monetary values are parsed to integer minor units (cents for
// COP/USD) and quantities to millionths (micros). Arithmetic uses
// BigInt internally and only returns safe integers or formatted
// strings. Never use JS floating-point for money.
// ============================================================

const DECIMAL_RE = /^[+-]?(?:\d+)(?:\.(\d*))?$/;

interface ParsedDecimal {
  negative: boolean;
  digits: bigint;
  scale: number;
}

function parseDecimal(value: unknown): ParsedDecimal | null {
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

function toFixedScaled(
  value: unknown,
  decimals: number,
  opts: { trim?: boolean } = {},
): string | null {
  const parsed = parseDecimal(value);
  if (!parsed) return null;
  const factor = BigInt(10) ** BigInt(parsed.scale);
  const base = BigInt(10) ** BigInt(decimals);
  // Round half away from zero to `decimals`.
  let scaled = (parsed.digits * base) / factor;
  const remainder = (parsed.digits * base) % factor;
  if (remainder * BigInt(2) >= factor) scaled += BigInt(1);
  if (parsed.negative && scaled !== BigInt(0)) scaled = -scaled;

  const sign = scaled < BigInt(0) ? "-" : "";
  const abs = scaled < BigInt(0) ? -scaled : scaled;
  if (decimals === 0) return `${sign}${abs.toString()}`;
  const digits = abs.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  let frac = digits.slice(-decimals);
  if (opts.trim) frac = frac.replace(/0+$/, "");
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

function toSafeNumber(value: bigint): number | null {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
}

function scaledInteger(value: unknown, decimals: number): bigint | null {
  const parsed = parseDecimal(value);
  if (!parsed) return null;
  const factor = BigInt(10) ** BigInt(parsed.scale);
  const base = BigInt(10) ** BigInt(decimals);
  let scaled = (parsed.digits * base) / factor;
  const remainder = (parsed.digits * base) % factor;
  if (remainder * BigInt(2) >= factor) scaled += BigInt(1);
  if (parsed.negative && scaled !== BigInt(0)) scaled = -scaled;
  return scaled;
}

export function parseDecimalToMinorUnits(
  value: unknown,
  decimals = 2,
): number | null {
  const scaled = scaledInteger(value, decimals);
  if (scaled === null) return null;
  return toSafeNumber(scaled);
}

export function parseQuantityToMicros(value: unknown): number | null {
  return parseDecimalToMinorUnits(value, 6);
}

/** Parse a tax rate like "19.00" (percent) to scaled 1e4 integer. */
export function parseRateToScaled(value: unknown, decimals = 4): number | null {
  return parseDecimalToMinorUnits(value, decimals);
}

export function normalizeMoneyString(value: unknown): string | null {
  const minor = parseDecimalToMinorUnits(value, 2);
  if (minor === null) return null;
  return formatDecimal(minor, 2);
}

export function normalizeQuantityString(value: unknown): string | null {
  return toFixedScaled(value, 6, { trim: true });
}

export function normalizeRateString(value: unknown): string | null {
  return toFixedScaled(value, 4, { trim: true });
}

export function formatDecimal(minorUnits: number, decimals = 2): string {
  const negative = minorUnits < 0;
  const abs = Math.abs(Math.trunc(minorUnits));
  if (decimals === 0) return `${negative ? "-" : ""}${abs}`;
  const digits = abs.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const frac = digits.slice(-decimals);
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/** Format COP minor units with Colombian grouping, e.g. "$ 1.234,56". */
export function formatCOP(minorUnits: number): string {
  const negative = minorUnits < 0;
  const abs = Math.abs(Math.trunc(minorUnits));
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const grouped = whole
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const cents = frac.toString().padStart(2, "0");
  return `${negative ? "-" : ""}$ ${grouped},${cents}`;
}

export function addMinor(a: number, b: number): number {
  return a + b;
}

export function subMinor(a: number, b: number): number {
  return a - b;
}

export function negateMinor(a: number): number {
  return -a;
}

export function compareMinor(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Multiply an amount in minor units by a percentage rate given as a
 * scaled integer (e.g. rate 19.0000 with decimals=4 => 190000) and
 * return rounded minor units (half away from zero).
 */
export function mulPercent(
  amountMinor: number,
  rateScaled: number,
  rateDecimals = 4,
): number | null {
  if (!Number.isSafeInteger(amountMinor) || !Number.isSafeInteger(rateScaled)) {
    return null;
  }
  const numerator = BigInt(amountMinor) * BigInt(rateScaled);
  const denominator = BigInt(100) * BigInt(10) ** BigInt(rateDecimals);
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const absRemainder = remainder < BigInt(0) ? -remainder : remainder;
  if (absRemainder * BigInt(2) >= denominator) {
    quotient += numerator < BigInt(0) ? -BigInt(1) : BigInt(1);
  }
  return toSafeNumber(quotient);
}

export function mulRate(
  amountMinor: number,
  rateScaled: number,
  rateDecimals = 4,
): number | null {
  return mulPercent(amountMinor, rateScaled, rateDecimals);
}
