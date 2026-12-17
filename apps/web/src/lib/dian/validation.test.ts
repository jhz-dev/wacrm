import { describe, expect, it } from "vitest";

import {
  computeNitDv,
  validateConfigForValidation,
  validateContactProfile,
  validateInvoiceDraft,
  validateInvoiceForIssue,
  validateNumberingRange,
  validateTaxId,
} from "./validation";
import { calculateInvoiceTotals, type InvoiceLineInput } from "./tax";
import {
  displayNumber,
  isValidNumberRange,
  normalizeInvoiceFileName,
} from "./numbering";
import type {
  DianConfigRow,
  DianContactProfileRow,
  ValidationIssue,
} from "./types";

function hasCode(issues: ValidationIssue[], code: string): boolean {
  return issues.some((entry) => entry.code === code);
}

const VALID_CONFIG: Partial<DianConfigRow> & { provider_token_enc?: string } = {
  provider: "matias",
  environment: "test",
  status: "validated",
  legal_name: "Emisor Test SAS",
  organization_type: "1",
  document_type_issuer: "31",
  nit: "900123456",
  dv: "8",
  tax_level_code: "48",
  tax_responsibilities: ["O-13"],
  municipality_code: "11001",
  municipality_name: "Bogotá",
  department_name: "Cundinamarca",
  address: "Calle 123 # 45-67",
  email: "emisor@example.test",
  prefix: "FE",
  range_from: 1,
  range_to: 1000,
  provider_token_enc: "encrypted-placeholder",
  certificate_enc: "cert-encrypted-placeholder",
  certificate_password_enc: "pass-encrypted-placeholder",
  certificate_expires_at: "2030-01-01",
};

const VALID_PROFILE: Partial<DianContactProfileRow> = {
  doc_type: "31",
  doc_number: "900123456",
  dv: "8",
  organization_type: "1",
  tax_level_code: "48",
  tax_responsibilities: ["O-13"],
  municipality_code: "11001",
  municipality_name: "Bogotá",
  department_name: "Cundinamarca",
  address: "Calle 123 # 45-67",
  email: "cliente@example.test",
  country_code: "CO",
};

const ITEM: InvoiceLineInput = {
  description: "Servicio de consultoría",
  quantityMicros: 1_000_000,
  unitPriceCents: 10_000,
  discountCents: 0,
  taxType: "iva",
  taxRateBp: 1900,
};

describe("dian/validation — NIT/DV and tax ids", () => {
  it("computes modulo-11 check digits and validates NIT/DV", () => {
    expect(computeNitDv("900123456")).toBe("8");
    expect(computeNitDv("900654321")).toBe("0");
    expect(computeNitDv("123")).toBeNull();

    expect(validateTaxId("31", "900123456", "8")).toEqual([]);
    expect(hasCode(validateTaxId("31", "900123456", "4"), "invalid_dv")).toBe(true);
    expect(hasCode(validateTaxId("31", "900123456", null), "invalid_dv")).toBe(true);
    expect(hasCode(validateTaxId("31", "12-34", "0"), "invalid_nit")).toBe(true);
    expect(hasCode(validateTaxId("99", "900123456", "8"), "invalid_doc_type")).toBe(
      true,
    );
    expect(validateTaxId("13", "CC12345", null)).toEqual([]);
    expect(hasCode(validateTaxId("13", "CC12345", "x"), "invalid_dv")).toBe(true);
  });

  it("validates prefix and numbering range", () => {
    expect(validateNumberingRange({ prefix: "FE", rangeFrom: 1, rangeTo: 10 })).toEqual(
      [],
    );
    expect(hasCode(validateNumberingRange({ prefix: "", rangeFrom: 1, rangeTo: 10 }), "prefix_missing")).toBe(true);
    expect(hasCode(validateNumberingRange({ prefix: "FE!", rangeFrom: 1, rangeTo: 10 }), "invalid_prefix")).toBe(true);
    expect(hasCode(validateNumberingRange({ prefix: "FE", rangeFrom: 10, rangeTo: 1 }), "invalid_range")).toBe(true);
    expect(hasCode(validateNumberingRange({ prefix: "FE", rangeFrom: 0, rangeTo: 1 }), "invalid_range")).toBe(true);
    expect(isValidNumberRange(1, 10)).toBe(true);
    expect(isValidNumberRange(10, 1)).toBe(false);
  });
});

describe("dian/validation — config and contact profile", () => {
  it("accepts a complete config and flags missing/invalid fields", () => {
    expect(validateConfigForValidation(VALID_CONFIG)).toEqual([]);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, legal_name: null }), "config_incomplete")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, provider_token_enc: null }), "config_incomplete")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, nit: "900123456", dv: "4" }), "invalid_dv")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, email: "bad" }), "invalid_email")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, municipality_code: "123" }), "invalid_municipality")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, prefix: "bad prefix" }), "invalid_prefix")).toBe(true);
    expect(hasCode(validateConfigForValidation({ ...VALID_CONFIG, range_to: 0 }), "invalid_range")).toBe(true);
  });

  it("accepts a complete contact profile and flags incomplete/invalid fields", () => {
    expect(validateContactProfile(VALID_PROFILE)).toEqual([]);
    expect(hasCode(validateContactProfile(null), "contact_profile_incomplete")).toBe(true);
    expect(hasCode(validateContactProfile({ ...VALID_PROFILE, email: null }), "contact_profile_incomplete")).toBe(true);
    expect(hasCode(validateContactProfile({ ...VALID_PROFILE, municipality_code: "abc" }), "invalid_municipality")).toBe(true);
    expect(hasCode(validateContactProfile({ ...VALID_PROFILE, dv: "0" }), "invalid_dv")).toBe(true);
  });
});

describe("dian/validation — invoice draft and issue", () => {
  it("validates draft items and tax rates", () => {
    expect(
      validateInvoiceDraft({ documentType: "invoice", currency: "COP", items: [ITEM] }),
    ).toEqual([]);
    expect(hasCode(validateInvoiceDraft({ items: [] }), "items_required")).toBe(true);
    expect(hasCode(validateInvoiceDraft({ currency: "USD", items: [ITEM] }), "currency_unsupported")).toBe(true);
    expect(
      hasCode(
        validateInvoiceDraft({ items: [{ ...ITEM, taxRateBp: 1000 }] }),
        "invalid_tax_rate",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceDraft({ items: [{ ...ITEM, description: "  " }] }),
        "invalid_description",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceDraft({ items: [{ ...ITEM, quantityMicros: 0 }] }),
        "invalid_quantity",
      ),
    ).toBe(true);
  });

  it("validates an invoice for issue across config, profile and totals", () => {
    const totals = calculateInvoiceTotals([ITEM]).totals;
    const invoice = {
      document_type: "invoice" as const,
      currency: "COP" as const,
      issue_date: "2026-12-15",
      subtotal_cents: totals.subtotalCents,
      discounts_cents: totals.discountsCents,
      iva_cents: totals.ivaCents,
      inc_cents: totals.incCents,
      ica_cents: totals.icaCents,
      tax_total_cents: totals.taxTotalCents,
      withholding_income_cents: totals.withholdingIncomeCents,
      withholding_iva_cents: totals.withholdingIvaCents,
      withholding_ica_cents: totals.withholdingIcaCents,
      withholding_total_cents: totals.withholdingTotalCents,
      total_cents: totals.totalCents,
    };
    const prodConfig: Partial<DianConfigRow> & { provider_token_enc?: string } = {
      ...VALID_CONFIG,
      environment: "prod",
      status: "ready",
      certificate_expires_at: "2030-01-01",
    };
    const now = new Date("2026-12-15T12:00:00Z");

    expect(
      validateInvoiceForIssue(invoice, [ITEM], prodConfig, VALID_PROFILE, now),
    ).toEqual([]);

    expect(
      hasCode(
        validateInvoiceForIssue(
          invoice,
          [ITEM],
          { ...prodConfig, status: "validated" },
          VALID_PROFILE,
          now,
        ),
        "environment_prod_requires_ready",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          invoice,
          [ITEM],
          { ...prodConfig, certificate_expires_at: "2020-01-01" },
          VALID_PROFILE,
          now,
        ),
        "certificate_expired",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          invoice,
          [ITEM],
          { ...prodConfig, status: "draft" },
          VALID_PROFILE,
          now,
        ),
        "config_not_ready",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(invoice, [ITEM], prodConfig, null, now),
        "contact_profile_incomplete",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          { ...invoice, total_cents: totals.totalCents + 1 },
          [ITEM],
          prodConfig,
          VALID_PROFILE,
          now,
        ),
        "total_mismatch",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          { ...invoice, currency: "USD" },
          [ITEM],
          prodConfig,
          VALID_PROFILE,
          now,
        ),
        "currency_unsupported",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          { document_type: "credit_note" },
          [ITEM],
          prodConfig,
          VALID_PROFILE,
          now,
        ),
        "credit_note_requires_accepted_invoice",
      ),
    ).toBe(true);
    expect(
      hasCode(
        validateInvoiceForIssue(
          {
            ...invoice,
            document_type: "credit_note",
            referred_invoice_id: "inv-original",
            referred_cufe: "a".repeat(96),
          },
          [ITEM],
          prodConfig,
          VALID_PROFILE,
          now,
          {
            referredInvoice: {
              status: "accepted",
              document_type: "invoice",
              total_cents: totals.totalCents - 1,
            },
          },
        ),
        "credit_note_exceeds_original",
      ),
    ).toBe(true);
  });

  it("formats display numbers and safe file names", () => {
    expect(displayNumber("FE", 42)).toBe("FE-42");
    expect(displayNumber(null, 42)).toBeNull();
    expect(displayNumber("FE", 0)).toBeNull();
    expect(normalizeInvoiceFileName("FE", 42)).toBe("Factura-FE-42.pdf");
    expect(normalizeInvoiceFileName(null, null)).toBe("Factura.pdf");
  });
});
