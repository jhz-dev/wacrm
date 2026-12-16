import { describe, expect, it } from "vitest";

import {
  calculateInvoiceTotals,
  validateTotals,
  type InvoiceLineInput,
} from "./tax";
import { DianError, type ValidationIssue } from "./types";

function line(overrides: Partial<InvoiceLineInput> = {}): InvoiceLineInput {
  return {
    description: "Servicio",
    quantityMicros: 1_000_000,
    unitPriceCents: 10_000,
    discountCents: 0,
    taxType: "iva",
    taxRateBp: 1900,
    ...overrides,
  };
}

function hasCode(issues: ValidationIssue[], code: string): boolean {
  return issues.some((entry) => entry.code === code);
}

describe("dian/tax — per-line and invoice totals", () => {
  it("calculates IVA 19%, 5%, 0%, exempt and excluded lines", () => {
    const calc = calculateInvoiceTotals([
      line({ taxType: "iva", taxRateBp: 1900 }),
      line({ taxType: "iva", taxRateBp: 500 }),
      line({ taxType: "iva", taxRateBp: 0 }),
      line({ taxType: "exempt", taxRateBp: 0 }),
      line({ taxType: "excluded", taxRateBp: 0 }),
    ]);
    expect(calc.lines.map((entry) => entry.taxCents)).toEqual([
      1900, 500, 0, 0, 0,
    ]);
    expect(calc.totals.ivaCents).toBe(2400);
    expect(calc.totals.subtotalCents).toBe(50_000);
    expect(calc.totals.taxTotalCents).toBe(2400);
    expect(calc.totals.totalCents).toBe(52_400);
  });

  it("separates INC and ICA from IVA", () => {
    const calc = calculateInvoiceTotals([
      line({ taxType: "iva", taxRateBp: 1900 }),
      line({ taxType: "inc", taxRateBp: 1000 }),
      line({ taxType: "ica", taxRateBp: 50 }),
      line({ taxType: "excluded", taxRateBp: 0, unitPriceCents: 5_000 }),
    ]);
    expect(calc.totals.ivaCents).toBe(1900);
    expect(calc.totals.incCents).toBe(1000);
    expect(calc.totals.icaCents).toBe(50);
    expect(calc.totals.taxTotalCents).toBe(2950);
    expect(calc.totals.subtotalCents).toBe(35_000);
    expect(calc.totals.totalCents).toBe(37_950);
  });

  it("handles fractional quantities, rounding and discounts", () => {
    const calc = calculateInvoiceTotals([
      line({
        quantityMicros: 2_500_000,
        unitPriceCents: 9_999,
        discountCents: 1_000,
        taxType: "iva",
        taxRateBp: 1900,
      }),
    ]);
    expect(calc.lines[0].grossCents).toBe(24_998);
    expect(calc.lines[0].taxBaseCents).toBe(23_998);
    expect(calc.lines[0].taxCents).toBe(4560);
    expect(calc.lines[0].lineTotalCents).toBe(28_558);
    expect(calc.totals.discountsCents).toBe(1000);
    expect(calc.totals.subtotalCents).toBe(23_998);
    expect(calc.totals.totalCents).toBe(28_558);
  });

  it("allows discount equal to gross (zero base/tax) and zero-price lines", () => {
    const calc = calculateInvoiceTotals([
      line({ discountCents: 10_000 }),
      line({ unitPriceCents: 0 }),
    ]);
    expect(calc.lines[0].taxBaseCents).toBe(0);
    expect(calc.lines[0].taxCents).toBe(0);
    expect(calc.lines[0].lineTotalCents).toBe(0);
    expect(calc.totals.totalCents).toBe(0);
  });

  it("calculates basic withholdings and total = subtotal + taxes - withholdings", () => {
    const calc = calculateInvoiceTotals(
      [line({ unitPriceCents: 1_000_000, taxType: "iva", taxRateBp: 1900 })],
      { incomeBp: 250, ivaBp: 1500, icaBp: 1100 },
    );
    expect(calc.totals.ivaCents).toBe(190_000);
    expect(calc.totals.withholdingIncomeCents).toBe(25_000);
    expect(calc.totals.withholdingIvaCents).toBe(28_500);
    expect(calc.totals.withholdingIcaCents).toBe(110_000);
    expect(calc.totals.withholdingTotalCents).toBe(163_500);
    expect(calc.totals.totalCents).toBe(1_026_500);
    expect(calc.withholdingRates).toEqual({
      incomeBp: 250,
      ivaBp: 1500,
      icaBp: 1100,
    });
  });

  it("rejects inconsistent inputs with typed errors", () => {
    expect(() => calculateInvoiceTotals([])).toThrow(DianError);
    expect(() =>
      calculateInvoiceTotals([line({ quantityMicros: 0 })]),
    ).toThrowError(expect.objectContaining({ code: "invalid_quantity" }));
    expect(() =>
      calculateInvoiceTotals([line({ discountCents: 10_001 })]),
    ).toThrowError(expect.objectContaining({ code: "invalid_discount" }));
    expect(() =>
      calculateInvoiceTotals([
        line({ taxType: "excluded", taxRateBp: 1900 }),
      ]),
    ).toThrowError(expect.objectContaining({ code: "invalid_tax_rate" }));
    expect(() =>
      calculateInvoiceTotals([line()], { incomeBp: 10_001 }),
    ).toThrowError(
      expect.objectContaining({ code: "invalid_withholding_rate" }),
    );
    expect(() =>
      calculateInvoiceTotals([line()], { incomeBp: -1 }),
    ).toThrowError(
      expect.objectContaining({ code: "invalid_withholding_rate" }),
    );
  });

  it("rejects negative totals when withholdings exceed the invoice", () => {
    expect(() =>
      calculateInvoiceTotals([line()], {
        incomeBp: 10_000,
        ivaBp: 10_000,
        icaBp: 10_000,
      }),
    ).toThrowError(expect.objectContaining({ code: "negative_total" }));
  });

  it("validates stored totals against calculated totals and arithmetic identities", () => {
    const calc = calculateInvoiceTotals([line()]);
    expect(validateTotals(calc.totals, calc.totals)).toEqual([]);

    const mismatch = validateTotals(
      { ...calc.totals, totalCents: calc.totals.totalCents + 1 },
      calc.totals,
    );
    expect(hasCode(mismatch, "total_mismatch")).toBe(true);

    const brokenArithmetic = validateTotals(
      {
        ...calc.totals,
        taxTotalCents: calc.totals.ivaCents + 1,
      },
      calc.totals,
    );
    expect(hasCode(brokenArithmetic, "total_mismatch")).toBe(true);
  });
});
