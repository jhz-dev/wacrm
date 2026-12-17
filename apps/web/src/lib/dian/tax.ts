// ============================================================
// dian/tax.ts — deterministic per-line and invoice totals.
//
// All monetary values are integer cents and rates are basis points.
// Calculations are pure (no DB, no env), use BigInt/half-up rounding
// and reject inconsistent/non-integer inputs.
// ============================================================

import {
  calcTaxCents,
  isSafeCents,
  mulPriceQtyCents,
  sumCents,
} from "./money";
import { MAX_ITEMS, MAX_WITHHOLDING_RATE_BP } from "./limits";
import {
  DIAN_TAX_TYPES,
  DianError,
  type DianTaxType,
  type DianWithholdingRates,
  type ValidationIssue,
} from "./types";

export interface InvoiceLineInput {
  description: string;
  itemCode?: string | null;
  unitCode?: string | null;
  quantityMicros: number;
  unitPriceCents: number;
  discountCents?: number;
  taxType: DianTaxType;
  taxRateBp: number;
}

export interface CalculatedInvoiceLine {
  lineNumber: number;
  description: string;
  itemCode: string | null;
  unitCode: string;
  quantityMicros: number;
  unitPriceCents: number;
  grossCents: number;
  discountCents: number;
  taxBaseCents: number;
  taxType: DianTaxType;
  taxRateBp: number;
  taxCents: number;
  lineTotalCents: number;
}

export interface InvoiceTotals {
  subtotalCents: number;
  discountsCents: number;
  ivaCents: number;
  incCents: number;
  icaCents: number;
  taxTotalCents: number;
  withholdingIncomeCents: number;
  withholdingIvaCents: number;
  withholdingIcaCents: number;
  withholdingTotalCents: number;
  totalCents: number;
}

export interface NormalizedWithholdingRates {
  incomeBp: number;
  ivaBp: number;
  icaBp: number;
}

export interface InvoiceCalculation {
  lines: CalculatedInvoiceLine[];
  totals: InvoiceTotals;
  withholdingRates: NormalizedWithholdingRates;
}

const TAX_TYPE_SET: ReadonlySet<string> = new Set(DIAN_TAX_TYPES);

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function normalizeRate(value: unknown, field: string): number {
  if (value === undefined || value === null) return 0;
  if (
    !isSafeInteger(value) ||
    value < 0 ||
    value > MAX_WITHHOLDING_RATE_BP
  ) {
    throw new DianError(
      "invalid_withholding_rate",
      `Invalid withholding rate for ${field}`,
    );
  }
  return value;
}

export function normalizeWithholdingRates(
  rates: DianWithholdingRates | null | undefined,
): NormalizedWithholdingRates {
  return {
    incomeBp: normalizeRate(rates?.incomeBp, "incomeBp"),
    ivaBp: normalizeRate(rates?.ivaBp, "ivaBp"),
    icaBp: normalizeRate(rates?.icaBp, "icaBp"),
  };
}

export function calculateLine(
  line: InvoiceLineInput,
  lineNumber: number,
): CalculatedInvoiceLine {
  if (
    !isSafeInteger(line.quantityMicros) ||
    line.quantityMicros <= 0
  ) {
    throw new DianError("invalid_quantity", "Quantity must be positive");
  }
  if (!isSafeCents(line.unitPriceCents)) {
    throw new DianError("invalid_amount", "Unit price must be non-negative cents");
  }
  const discountCents = line.discountCents ?? 0;
  if (!isSafeCents(discountCents)) {
    throw new DianError("invalid_discount", "Discount must be non-negative cents");
  }
  const grossCents = mulPriceQtyCents(line.unitPriceCents, line.quantityMicros);
  if (grossCents === null) {
    throw new DianError("invalid_amount", "Line gross amount overflow");
  }
  if (discountCents > grossCents) {
    throw new DianError("invalid_discount", "Discount exceeds line gross amount");
  }
  if (!TAX_TYPE_SET.has(line.taxType)) {
    throw new DianError("invalid_tax_type", "Unsupported tax type");
  }
  if (
    !isSafeInteger(line.taxRateBp) ||
    line.taxRateBp < 0 ||
    line.taxRateBp > 10_000
  ) {
    throw new DianError("invalid_tax_rate", "Tax rate must be between 0 and 10000 bp");
  }
  const exempt = line.taxType === "exempt" || line.taxType === "excluded";
  if (exempt && line.taxRateBp !== 0) {
    throw new DianError(
      "invalid_tax_rate",
      "Exempt/excluded lines must have a zero tax rate",
    );
  }

  const taxBaseCents = grossCents - discountCents;
  const taxCents = exempt ? 0 : calcTaxCents(taxBaseCents, line.taxRateBp);
  if (taxCents === null) {
    throw new DianError("invalid_tax_rate", "Tax calculation failed");
  }
  const lineTotalCents = sumCents([taxBaseCents, taxCents]);

  return {
    lineNumber,
    description: line.description,
    itemCode: line.itemCode ?? null,
    unitCode: line.unitCode ?? "94",
    quantityMicros: line.quantityMicros,
    unitPriceCents: line.unitPriceCents,
    grossCents,
    discountCents,
    taxBaseCents,
    taxType: line.taxType,
    taxRateBp: line.taxRateBp,
    taxCents,
    lineTotalCents,
  };
}

export function calculateInvoiceTotals(
  items: readonly InvoiceLineInput[],
  withholdingRates: DianWithholdingRates | null | undefined = {},
): InvoiceCalculation {
  if (!Array.isArray(items) || items.length === 0) {
    throw new DianError("items_required", "At least one invoice item is required");
  }
  if (items.length > MAX_ITEMS) {
    throw new DianError("too_many_items", "Invoice has too many items");
  }

  const lines = items.map((item, index) => calculateLine(item, index + 1));
  const subtotalCents = sumCents(lines.map((line) => line.taxBaseCents));
  const discountsCents = sumCents(lines.map((line) => line.discountCents));
  const ivaCents = sumCents(
    lines.filter((line) => line.taxType === "iva").map((line) => line.taxCents),
  );
  const incCents = sumCents(
    lines.filter((line) => line.taxType === "inc").map((line) => line.taxCents),
  );
  const icaCents = sumCents(
    lines.filter((line) => line.taxType === "ica").map((line) => line.taxCents),
  );
  const taxTotalCents = sumCents([ivaCents, incCents, icaCents]);

  const normalizedRates = normalizeWithholdingRates(withholdingRates);
  const withholdingIncomeCents =
    calcTaxCents(subtotalCents, normalizedRates.incomeBp) ?? 0;
  const withholdingIvaCents =
    calcTaxCents(ivaCents, normalizedRates.ivaBp) ?? 0;
  const withholdingIcaCents =
    calcTaxCents(subtotalCents, normalizedRates.icaBp) ?? 0;
  const withholdingTotalCents = sumCents([
    withholdingIncomeCents,
    withholdingIvaCents,
    withholdingIcaCents,
  ]);

  const totalBig =
    BigInt(subtotalCents) +
    BigInt(taxTotalCents) -
    BigInt(withholdingTotalCents);
  if (totalBig < BigInt(0)) {
    throw new DianError(
      "negative_total",
      "Withholdings exceed the invoice total",
    );
  }
  const totalCents = Number(totalBig);
  if (!Number.isSafeInteger(totalCents)) {
    throw new DianError("amount_overflow", "Invoice total exceeds safe range");
  }

  const totals: InvoiceTotals = {
    subtotalCents,
    discountsCents,
    ivaCents,
    incCents,
    icaCents,
    taxTotalCents,
    withholdingIncomeCents,
    withholdingIvaCents,
    withholdingIcaCents,
    withholdingTotalCents,
    totalCents,
  };

  return { lines, totals, withholdingRates: normalizedRates };
}

const TOTAL_FIELDS: readonly (keyof InvoiceTotals)[] = [
  "subtotalCents",
  "discountsCents",
  "ivaCents",
  "incCents",
  "icaCents",
  "taxTotalCents",
  "withholdingIncomeCents",
  "withholdingIvaCents",
  "withholdingIcaCents",
  "withholdingTotalCents",
  "totalCents",
];

/**
 * Validate stored totals against calculated totals and the arithmetic
 * identities enforced by the DB CHECK constraints.
 */
export function validateTotals(
  actual: Partial<InvoiceTotals>,
  expected: InvoiceTotals,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const field of TOTAL_FIELDS) {
    if (actual[field] !== undefined && actual[field] !== expected[field]) {
      issues.push({
        code: "total_mismatch",
        severity: "error",
        field,
        messageKey: "total_mismatch",
      });
    }
  }
  const read = (field: keyof InvoiceTotals): number => {
    const value = actual[field] ?? 0;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value
      : Number.NaN;
  };
  for (const field of TOTAL_FIELDS) {
    const value = actual[field];
    if (
      value !== undefined &&
      !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    ) {
      issues.push({
        code: "invalid_total",
        severity: "error",
        field,
        messageKey: "invalid_total",
      });
    }
  }
  const subtotal = read("subtotalCents");
  const iva = read("ivaCents");
  const inc = read("incCents");
  const ica = read("icaCents");
  const taxTotal = read("taxTotalCents");
  const withdrawalIncome = read("withholdingIncomeCents");
  const withholdingIva = read("withholdingIvaCents");
  const withholdingIca = read("withholdingIcaCents");
  const withholdingTotal = read("withholdingTotalCents");
  const total = read("totalCents");

  if (taxTotal !== iva + inc + ica) {
    issues.push({
      code: "total_mismatch",
      severity: "error",
      field: "taxTotalCents",
      messageKey: "total_mismatch",
    });
  }
  if (withholdingTotal !== withdrawalIncome + withholdingIva + withholdingIca) {
    issues.push({
      code: "total_mismatch",
      severity: "error",
      field: "withholdingTotalCents",
      messageKey: "total_mismatch",
    });
  }
  if (total !== subtotal + taxTotal - withholdingTotal) {
    issues.push({
      code: "total_mismatch",
      severity: "error",
      field: "totalCents",
      messageKey: "total_mismatch",
    });
  }
  return issues;
}
