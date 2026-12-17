// ============================================================
// parser/validation.ts — deterministic arithmetic/business checks
// over a CanonicalDocument. All money math runs in integer minor
// units with explicit tolerances; no floating point is used for
// totals or tax identities.
// ============================================================

import {
  mulPercent,
  parseDecimalToMinorUnits,
  parseRateToScaled,
} from "./money";
import { MAX_LINES } from "./limits";
import type {
  CanonicalDocument,
  ValidationCheck,
  ValidationIssue,
  ValidationReport,
} from "./types";

const ONE_CENT = 1;

function formatMinor(minor: number): string {
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = (abs % 100).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function isValidIsoDate(value: string | null): boolean {
  if (!value) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function validateCanonical(doc: CanonicalDocument): ValidationReport {
  const checks: ValidationCheck[] = [];
  const issues: ValidationIssue[] = [];

  const addIssue = (issue: ValidationIssue) => {
    issues.push({ ...issue, messageKey: issue.messageKey ?? issue.code });
  };

  const addCheck = (
    code: string,
    label: string,
    ok: boolean,
    extra: { expected?: string; actual?: string; tolerance?: string } = {},
  ) => {
    checks.push({ code, label, ok, ...extra });
  };

  // --- Document type / lines -------------------------------------------------
  if (doc.lines.length === 0) {
    addCheck("lines_present", "At least one line", false);
    addIssue({ code: "missing_lines", severity: "error", field: "lines" });
  } else if (doc.lines.length > MAX_LINES) {
    addCheck("lines_present", "At most MAX_LINES lines", false);
    addIssue({ code: "too_many_lines", severity: "error", field: "lines" });
  } else {
    addCheck("lines_present", "At least one line", true);
  }

  // --- CUFE ---------------------------------------------------------------
  if (!doc.cufe || doc.cufe.trim() === "") {
    addCheck("cufe_present", "CUFE present", false);
    addIssue({ code: "missing_cufe", severity: "error", field: "cufe" });
  } else {
    addCheck("cufe_present", "CUFE present", true);
    const valid = /^[0-9a-f]{96}$/.test(doc.cufe.trim().toLowerCase());
    addCheck("cufe_format", "CUFE is 96 hex chars", valid);
    if (!valid) {
      addIssue({ code: "invalid_cufe", severity: "warning", field: "cufe" });
    }
  }

  // --- Currency -------------------------------------------------------------
  const currencyOk =
    typeof doc.currency === "string" && /^[A-Z]{3}$/.test(doc.currency.trim());
  addCheck("currency", "ISO 4217 currency", currencyOk);
  if (!currencyOk) {
    addIssue({ code: "invalid_currency", severity: "error", field: "currency" });
  }

  // --- Issue date -----------------------------------------------------------
  const dateOk = isValidIsoDate(doc.issue_date);
  addCheck("issue_date", "Valid issue date", dateOk);
  if (!dateOk) {
    addIssue({ code: "invalid_date", severity: "error", field: "issue_date" });
  }

  // --- Parties --------------------------------------------------------------
  const supplierOk = Boolean(
    doc.supplier && (doc.supplier.name || doc.supplier.id_number),
  );
  addCheck("supplier", "Supplier present", supplierOk);
  if (!supplierOk) {
    addIssue({ code: "missing_supplier", severity: "error", field: "supplier" });
  } else if (doc.supplier) {
    const id = doc.supplier.id_number?.trim() ?? "";
    if (id && !/^\d{5,15}$/.test(id)) {
      addIssue({
        code: "invalid_nit",
        severity: "warning",
        field: "supplier.id_number",
      });
    }
    const dv = doc.supplier.check_digit?.trim() ?? "";
    if (dv && !/^\d$/.test(dv)) {
      addIssue({
        code: "invalid_nit",
        severity: "warning",
        field: "supplier.check_digit",
      });
    }
  }

  const customerOk = Boolean(
    doc.customer && (doc.customer.name || doc.customer.id_number),
  );
  addCheck("customer", "Customer present", customerOk);
  if (!customerOk) {
    addIssue({ code: "missing_customer", severity: "error", field: "customer" });
  }

  // --- Credit note reference (warning) --------------------------------------
  if (doc.document_type === "credit_note") {
    const hasRef = Boolean(doc.referenced_invoice || doc.referenced_cufe);
    addCheck("credit_note_reference", "Credit note references a document", hasRef);
    if (!hasRef) {
      addIssue({
        code: "missing_reference",
        severity: "warning",
        field: "referenced_invoice",
      });
    }
  }

  // --- Totals presence and arithmetic --------------------------------------
  const lineExtension = parseDecimalToMinorUnits(doc.totals.line_extension, 2);
  const taxExclusive = parseDecimalToMinorUnits(doc.totals.tax_exclusive, 2);
  const taxInclusive = parseDecimalToMinorUnits(doc.totals.tax_inclusive, 2);
  const allowance = parseDecimalToMinorUnits(doc.totals.allowance_total, 2) ?? 0;
  const charge = parseDecimalToMinorUnits(doc.totals.charge_total, 2) ?? 0;
  const prepaid = parseDecimalToMinorUnits(doc.totals.prepaid_amount, 2) ?? 0;
  const payable = parseDecimalToMinorUnits(doc.totals.payable_amount, 2);

  const missingTotals: string[] = [];
  if (lineExtension === null) missingTotals.push("totals.line_extension");
  if (taxExclusive === null) missingTotals.push("totals.tax_exclusive");
  if (taxInclusive === null) missingTotals.push("totals.tax_inclusive");
  if (payable === null) missingTotals.push("totals.payable_amount");
  for (const field of missingTotals) {
    addIssue({ code: "missing_total", severity: "error", field });
  }
  addCheck("totals_present", "Required totals present", missingTotals.length === 0);

  // Sum of line totals vs LineExtensionAmount.
  if (lineExtension !== null) {
    let lineSum = 0;
    let linesValid = true;
    for (const line of doc.lines) {
      const total = parseDecimalToMinorUnits(line.line_total, 2);
      if (total === null) {
        linesValid = false;
        continue;
      }
      lineSum += total;
    }
    const tolerance = Math.max(ONE_CENT, doc.lines.length * ONE_CENT);
    const ok = linesValid && Math.abs(lineSum - lineExtension) <= tolerance;
    addCheck("arithmetic_line_sum", "Sum of lines = LineExtensionAmount", ok, {
      expected: formatMinor(lineExtension),
      actual: linesValid ? formatMinor(lineSum) : "invalid",
      tolerance: formatMinor(tolerance),
    });
    if (!ok) {
      addIssue({
        code: "arithmetic_line_sum",
        severity: "error",
        field: "totals.line_extension",
      });
    }
  }

  // TaxExclusive = LineExtension - Allowance + Charge.
  if (lineExtension !== null && taxExclusive !== null) {
    const expected = lineExtension - allowance + charge;
    const ok = Math.abs(expected - taxExclusive) <= ONE_CENT;
    addCheck(
      "arithmetic_tax_exclusive",
      "TaxExclusive = LineExtension - Allowance + Charge",
      ok,
      {
        expected: formatMinor(expected),
        actual: formatMinor(taxExclusive),
        tolerance: formatMinor(ONE_CENT),
      },
    );
    if (!ok) {
      addIssue({
        code: "arithmetic_tax_exclusive",
        severity: "error",
        field: "totals.tax_exclusive",
      });
    }
  }

  // Total taxes from top-level tax entries.
  let totalTaxes = 0;
  let taxesValid = true;
  for (let i = 0; i < doc.taxes.length; i += 1) {
    const amount = parseDecimalToMinorUnits(doc.taxes[i].amount, 2);
    if (amount === null) {
      taxesValid = false;
      addIssue({
        code: "invalid_amount",
        severity: "error",
        field: `taxes.${i}.amount`,
      });
      continue;
    }
    totalTaxes += amount;
  }

  // TaxInclusive = TaxExclusive + total taxes.
  if (taxExclusive !== null && taxInclusive !== null) {
    const expected = taxExclusive + totalTaxes;
    const ok = taxesValid && Math.abs(expected - taxInclusive) <= ONE_CENT;
    addCheck(
      "arithmetic_tax_inclusive",
      "TaxInclusive = TaxExclusive + total taxes",
      ok,
      {
        expected: formatMinor(expected),
        actual: formatMinor(taxInclusive),
        tolerance: formatMinor(ONE_CENT),
      },
    );
    if (!ok) {
      addIssue({
        code: "arithmetic_tax_inclusive",
        severity: "error",
        field: "totals.tax_inclusive",
      });
    }
  }

  // Payable = TaxInclusive - Prepaid.
  if (taxInclusive !== null && payable !== null) {
    const expected = taxInclusive - prepaid;
    const ok = Math.abs(expected - payable) <= ONE_CENT;
    addCheck("arithmetic_payable", "Payable = TaxInclusive - Prepaid", ok, {
      expected: formatMinor(expected),
      actual: formatMinor(payable),
      tolerance: formatMinor(ONE_CENT),
    });
    if (!ok) {
      addIssue({
        code: "arithmetic_payable",
        severity: "error",
        field: "totals.payable_amount",
      });
    }
  }

  // Per-line tax check: base * rate / 100 ~= tax_amount.
  let allLineTaxesOk = true;
  for (let i = 0; i < doc.lines.length; i += 1) {
    const line = doc.lines[i];
    const base = parseDecimalToMinorUnits(line.tax_base, 2);
    const rate = parseRateToScaled(line.tax_rate, 4);
    const taxAmount = parseDecimalToMinorUnits(line.tax_amount, 2);
    if (base === null || rate === null || taxAmount === null) {
      allLineTaxesOk = false;
      addIssue({
        code: "line_tax_mismatch",
        severity: "error",
        field: `lines.${i}.tax_amount`,
      });
      continue;
    }
    const expected = mulPercent(base, rate, 4);
    if (expected === null || Math.abs(expected - taxAmount) > ONE_CENT) {
      allLineTaxesOk = false;
      addIssue({
        code: "line_tax_mismatch",
        severity: "error",
        field: `lines.${i}.tax_amount`,
      });
    }
  }
  addCheck("line_tax_arithmetic", "Line tax = base * rate / 100", allLineTaxesOk);

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const info = issues.filter((i) => i.severity === "info").length;

  return {
    ok: errors === 0,
    checks,
    issues,
    summary: { errors, warnings, info },
  };
}
