import { describe, expect, it } from "vitest";

import {
  creditNoteXml,
  debitNoteXml,
  invoiceMixedTaxXml,
  invoiceWithWithholdingXml,
  invoiceXml,
  xmlBytes,
} from "./__fixtures__/ubl";
import type { CanonicalDocument, ValidationReport } from "./types";
import { validateCanonical } from "./validation";
import { parseUbl } from "./xml";

function docFrom(xml: string): CanonicalDocument {
  return parseUbl(xmlBytes(xml)).document;
}

function clone(doc: CanonicalDocument): CanonicalDocument {
  return JSON.parse(JSON.stringify(doc)) as CanonicalDocument;
}

function codes(report: ValidationReport): string[] {
  return report.issues.map((issue) => issue.code);
}

describe("parser/validation", () => {
  it("accepts clean Invoice, mixed-tax, withholding, CreditNote and DebitNote", () => {
    for (const xml of [
      invoiceXml(),
      invoiceMixedTaxXml(),
      invoiceWithWithholdingXml(),
      creditNoteXml(),
      debitNoteXml(),
    ]) {
      const report = validateCanonical(docFrom(xml));
      expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.summary.errors).toBe(0);
    }
  });

  it("flags arithmetic mismatches with stable issue codes", () => {
    const payable = validateCanonical(
      docFrom(invoiceXml({ payable: "1200.00" })),
    );
    expect(payable.ok).toBe(false);
    expect(codes(payable)).toContain("arithmetic_payable");
    const check = payable.checks.find((c) => c.code === "arithmetic_payable");
    expect(check?.ok).toBe(false);

    const lineSum = validateCanonical(
      docFrom(invoiceXml({ lineExtension: "900.00" })),
    );
    expect(codes(lineSum)).toContain("arithmetic_line_sum");

    const taxExclusive = validateCanonical(
      docFrom(invoiceXml({ taxExclusive: "1010.00" })),
    );
    expect(codes(taxExclusive)).toContain("arithmetic_tax_exclusive");

    const taxInclusive = validateCanonical(
      docFrom(invoiceXml({ taxInclusive: "1200.00", payable: "1200.00" })),
    );
    expect(codes(taxInclusive)).toContain("arithmetic_tax_inclusive");
  });

  it("tolerates 0.01 rounding per identity but not 0.02", () => {
    expect(
      validateCanonical(docFrom(invoiceXml({ payable: "1190.01" }))).ok,
    ).toBe(true);
    expect(
      validateCanonical(docFrom(invoiceXml({ payable: "1190.02" }))).ok,
    ).toBe(false);
  });

  it("flags per-line tax mismatch", () => {
    const doc = clone(docFrom(invoiceXml()));
    doc.lines[0].tax_amount = "50.00";
    const report = validateCanonical(doc);
    expect(report.ok).toBe(false);
    expect(codes(report)).toContain("line_tax_mismatch");
    expect(report.issues.find((i) => i.code === "line_tax_mismatch")?.field).toBe(
      "lines.0.tax_amount",
    );
  });

  it("flags missing lines, totals, parties, CUFE, date and currency", () => {
    const doc = clone(docFrom(invoiceXml()));
    doc.lines = [];
    doc.totals.payable_amount = null;
    doc.supplier = null;
    doc.customer = null;
    doc.cufe = null;
    doc.issue_date = "2026-13-40";
    doc.currency = "PESO";
    const report = validateCanonical(doc);
    expect(report.ok).toBe(false);
    const found = codes(report);
    expect(found).toContain("missing_lines");
    expect(found).toContain("missing_total");
    expect(found).toContain("missing_supplier");
    expect(found).toContain("missing_customer");
    expect(found).toContain("missing_cufe");
    expect(found).toContain("invalid_date");
    expect(found).toContain("invalid_currency");
  });

  it("treats invalid CUFE format, invalid NIT and missing credit reference as warnings", () => {
    const doc = clone(docFrom(creditNoteXml()));
    doc.cufe = "not-hex";
    doc.referenced_invoice = null;
    doc.referenced_cufe = null;
    if (doc.supplier) doc.supplier.id_number = "ABC";
    const report = validateCanonical(doc);
    expect(report.ok).toBe(true);
    expect(codes(report)).toContain("invalid_cufe");
    expect(codes(report)).toContain("missing_reference");
    expect(codes(report)).toContain("invalid_nit");
    expect(report.issues.every((i) => i.severity === "warning")).toBe(true);
  });
});
