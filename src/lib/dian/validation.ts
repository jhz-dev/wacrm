// ============================================================
// dian/validation.ts — deterministic fiscal/arithmetic validators.
//
// Returns stable issue codes (used as i18n keys by API/UI). No DB,
// no network, no PII logging.
// ============================================================

import { MAX_ITEMS } from "./limits";
import {
  calculateInvoiceTotals,
  validateTotals,
  type InvoiceLineInput,
  type InvoiceTotals,
} from "./tax";
import {
  DIAN_DOC_TYPES,
  DIAN_TAX_TYPES,
  DianError,
  type DianConfigRow,
  type DianContactProfileRow,
  type DianDocumentType,
  type DianInvoiceRow,
  type DianTaxType,
  type DianWithholdingRates,
  type ValidationIssue,
  type ValidationReport,
} from "./types";

const DOC_TYPE_SET: ReadonlySet<string> = new Set(DIAN_DOC_TYPES);
const TAX_TYPE_SET: ReadonlySet<string> = new Set(DIAN_TAX_TYPES);
const NIT_WEIGHTS = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MUNICIPALITY_RE = /^\d{5}$/;
const PREFIX_RE = /^[A-Za-z0-9]{1,10}$/;
const NIT_RE = /^\d{5,15}$/;
const DOC_NUMBER_RE = /^[0-9A-Za-z]{3,20}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function issue(
  code: string,
  field?: string,
  severity: ValidationIssue["severity"] = "error",
): ValidationIssue {
  return { code, severity, field, messageKey: code };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === "string";
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [year, month, day] = trimmed.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= 254 &&
    EMAIL_RE.test(value.trim())
  );
}

export function isValidMunicipalityCode(value: unknown): value is string {
  return typeof value === "string" && MUNICIPALITY_RE.test(value.trim());
}

export function isValidPrefix(value: unknown): value is string {
  return typeof value === "string" && PREFIX_RE.test(value.trim());
}

/**
 * Colombian NIT check digit (modulo 11), right-to-left weights.
 * Returns the expected digit or null when the NIT is not 5-15 digits.
 */
export function computeNitDv(nit: string): string | null {
  const digits = nit.trim();
  if (!NIT_RE.test(digits)) return null;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits[digits.length - 1 - i]);
    sum += digit * NIT_WEIGHTS[i];
  }
  const mod = sum % 11;
  return String(mod > 1 ? 11 - mod : mod);
}

export function validateNitAndDv(
  nit: unknown,
  dv: unknown,
  fieldPrefix = "",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nitField = fieldPrefix ? `${fieldPrefix}nit` : "nit";
  const dvField = fieldPrefix ? `${fieldPrefix}dv` : "dv";
  if (!isNonEmptyString(nit) || !NIT_RE.test(nit.trim())) {
    issues.push(issue("invalid_nit", nitField));
  }
  if (!isNonEmptyString(dv) || !/^\d$/.test(dv.trim())) {
    issues.push(issue("invalid_dv", dvField));
  } else if (isNonEmptyString(nit) && NIT_RE.test(nit.trim())) {
    const expected = computeNitDv(nit);
    if (expected === null || expected !== dv.trim()) {
      issues.push(issue("invalid_dv", dvField));
    }
  }
  return issues;
}

export function validateTaxId(
  docType: unknown,
  docNumber: unknown,
  dv: unknown,
  fieldPrefix = "",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const typeField = fieldPrefix ? `${fieldPrefix}doc_type` : "doc_type";
  const numberField = fieldPrefix ? `${fieldPrefix}doc_number` : "doc_number";
  const dvField = fieldPrefix ? `${fieldPrefix}dv` : "dv";

  if (!isNonEmptyString(docType) || !DOC_TYPE_SET.has(docType.trim())) {
    issues.push(issue("invalid_doc_type", typeField));
  }
  if (!isNonEmptyString(docNumber) || !DOC_NUMBER_RE.test(docNumber.trim())) {
    issues.push(issue("invalid_doc_number", numberField));
  }
  const normalizedType = isNonEmptyString(docType) ? docType.trim() : "";
  const normalizedNumber = isNonEmptyString(docNumber) ? docNumber.trim() : "";

  if (normalizedType === "31") {
    if (!NIT_RE.test(normalizedNumber)) {
      issues.push(issue("invalid_nit", numberField));
    }
    if (!isNonEmptyString(dv) || !/^\d$/.test(dv.trim())) {
      issues.push(issue("invalid_dv", dvField));
    } else {
      const expected = computeNitDv(normalizedNumber);
      if (expected === null || expected !== dv.trim()) {
        issues.push(issue("invalid_dv", dvField));
      }
    }
  } else if (dv !== undefined && dv !== null && dv !== "") {
    if (typeof dv !== "string" || !/^\d$/.test(dv.trim())) {
      issues.push(issue("invalid_dv", dvField));
    }
  }
  return issues;
}

export function validateNumberingRange(input: {
  prefix?: unknown;
  rangeFrom?: unknown;
  rangeTo?: unknown;
}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isNonEmptyString(input.prefix)) {
    issues.push(issue("prefix_missing", "prefix"));
  } else if (!PREFIX_RE.test(String(input.prefix).trim())) {
    issues.push(issue("invalid_prefix", "prefix"));
  }
  const from = input.rangeFrom;
  const to = input.rangeTo;
  const fromOk =
    typeof from === "number" && Number.isSafeInteger(from) && from > 0;
  const toOk = typeof to === "number" && Number.isSafeInteger(to) && to > 0;
  if (!fromOk || !toOk || (fromOk && toOk && (to as number) < (from as number))) {
    issues.push(issue("invalid_range", "range"));
  }
  return issues;
}

export type ConfigValidationInput = Partial<DianConfigRow> & {
  hasProviderToken?: boolean;
};

/**
 * Local validation for the issuer config. Complete + token => eligible
 * for `validated`; otherwise `draft`.
 */
export function validateConfigForValidation(
  config: ConfigValidationInput,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (!isNonEmptyString(config.legal_name)) {
    issues.push(issue("config_incomplete", "legal_name"));
  } else if (config.legal_name.length > 300) {
    issues.push(issue("config_incomplete", "legal_name"));
  }
  if (!isNonEmptyString(config.organization_type)) {
    issues.push(issue("config_incomplete", "organization_type"));
  }
  if (!isNonEmptyString(config.tax_level_code)) {
    issues.push(issue("config_incomplete", "tax_level_code"));
  }
  if (
    config.document_type_issuer !== undefined &&
    config.document_type_issuer !== null &&
    !DOC_TYPE_SET.has(String(config.document_type_issuer))
  ) {
    issues.push(issue("invalid_doc_type", "document_type_issuer"));
  }
  issues.push(...validateNitAndDv(config.nit, config.dv));
  if (!isNonEmptyString(config.municipality_code)) {
    issues.push(issue("config_incomplete", "municipality_code"));
  } else if (!isValidMunicipalityCode(config.municipality_code)) {
    issues.push(issue("invalid_municipality", "municipality_code"));
  }
  if (!isNonEmptyString(config.address)) {
    issues.push(issue("config_incomplete", "address"));
  }
  if (!isNonEmptyString(config.email)) {
    issues.push(issue("config_incomplete", "email"));
  } else if (!isValidEmail(config.email)) {
    issues.push(issue("invalid_email", "email"));
  }
  issues.push(
    ...validateNumberingRange({
      prefix: config.prefix,
      rangeFrom: config.range_from,
      rangeTo: config.range_to,
    }),
  );
  const hasToken =
    config.hasProviderToken === true ||
    (typeof config.provider_token_enc === "string" &&
      config.provider_token_enc.length > 0);
  if (!hasToken) {
    issues.push(issue("config_incomplete", "provider_token"));
  }

  return issues;
}

export type ContactProfileValidationInput = Partial<DianContactProfileRow>;

export function validateContactProfile(
  profile: ContactProfileValidationInput | null | undefined,
): ValidationIssue[] {
  if (!profile) {
    return [issue("contact_profile_incomplete", "profile")];
  }
  const issues: ValidationIssue[] = [];
  issues.push(
    ...validateTaxId(profile.doc_type, profile.doc_number, profile.dv),
  );
  if (!isNonEmptyString(profile.organization_type)) {
    issues.push(issue("contact_profile_incomplete", "organization_type"));
  }
  if (!isNonEmptyString(profile.tax_level_code)) {
    issues.push(issue("contact_profile_incomplete", "tax_level_code"));
  }
  if (!isNonEmptyString(profile.municipality_code)) {
    issues.push(issue("contact_profile_incomplete", "municipality_code"));
  } else if (!isValidMunicipalityCode(profile.municipality_code)) {
    issues.push(issue("invalid_municipality", "municipality_code"));
  }
  if (!isNonEmptyString(profile.address)) {
    issues.push(issue("contact_profile_incomplete", "address"));
  }
  if (!isNonEmptyString(profile.email)) {
    issues.push(issue("contact_profile_incomplete", "email"));
  } else if (!isValidEmail(profile.email)) {
    issues.push(issue("invalid_email", "email"));
  }
  if (profile.country_code !== undefined && profile.country_code !== null) {
    if (!/^[A-Z]{2}$/.test(String(profile.country_code))) {
      issues.push(issue("invalid_country", "country_code"));
    }
  }
  return issues;
}

export interface InvoiceDraftValidationInput {
  documentType?: string;
  currency?: string;
  issueDate?: string | null;
  notes?: string | null;
  items?: readonly InvoiceLineInput[];
  withholdingRates?: DianWithholdingRates | null;
}

export function validateInvoiceLineInput(
  line: InvoiceLineInput,
  index: number,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const prefix = `items.${index}.`;
  if (
    typeof line.description !== "string" ||
    line.description.trim().length === 0 ||
    line.description.length > 1000
  ) {
    issues.push(issue("invalid_description", `${prefix}description`));
  }
  if (
    line.itemCode !== undefined &&
    line.itemCode !== null &&
    line.itemCode.length > 100
  ) {
    issues.push(issue("invalid_item_code", `${prefix}item_code`));
  }
  if (
    line.unitCode !== undefined &&
    line.unitCode !== null &&
    (line.unitCode.length === 0 || line.unitCode.length > 20)
  ) {
    issues.push(issue("invalid_unit_code", `${prefix}unit_code`));
  }
  if (
    typeof line.quantityMicros !== "number" ||
    !Number.isSafeInteger(line.quantityMicros) ||
    line.quantityMicros <= 0
  ) {
    issues.push(issue("invalid_quantity", `${prefix}quantity_micros`));
  }
  if (
    typeof line.unitPriceCents !== "number" ||
    !Number.isSafeInteger(line.unitPriceCents) ||
    line.unitPriceCents < 0
  ) {
    issues.push(issue("invalid_amount", `${prefix}unit_price_cents`));
  }
  if (
    line.discountCents !== undefined &&
    (typeof line.discountCents !== "number" ||
      !Number.isSafeInteger(line.discountCents) ||
      line.discountCents < 0)
  ) {
    issues.push(issue("invalid_discount", `${prefix}discount_cents`));
  }
  if (!TAX_TYPE_SET.has(line.taxType)) {
    issues.push(issue("invalid_tax_type", `${prefix}tax_type`));
  }
  const rate = line.taxRateBp;
  if (
    typeof rate !== "number" ||
    !Number.isSafeInteger(rate) ||
    rate < 0 ||
    rate > 10_000
  ) {
    issues.push(issue("invalid_tax_rate", `${prefix}tax_rate_bp`));
  } else if (line.taxType === "exempt" || line.taxType === "excluded") {
    if (rate !== 0) {
      issues.push(issue("invalid_tax_rate", `${prefix}tax_rate_bp`));
    }
  } else if (line.taxType === "iva") {
    if (![0, 500, 1900].includes(rate)) {
      issues.push(issue("invalid_tax_rate", `${prefix}tax_rate_bp`));
    }
  }
  return issues;
}

export function validateInvoiceDraft(
  input: InvoiceDraftValidationInput,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (
    input.documentType !== undefined &&
    input.documentType !== "invoice" &&
    input.documentType !== "credit_note"
  ) {
    issues.push(issue("invalid_document_type", "document_type"));
  }
  if (input.currency !== undefined && input.currency !== "COP") {
    issues.push(issue("currency_unsupported", "currency"));
  }
  if (
    input.issueDate !== undefined &&
    input.issueDate !== null &&
    !isValidIsoDate(input.issueDate)
  ) {
    issues.push(issue("invalid_date", "issue_date"));
  }
  if (
    input.notes !== undefined &&
    input.notes !== null &&
    input.notes.length > 1000
  ) {
    issues.push(issue("notes_too_long", "notes"));
  }
  const items = input.items ?? [];
  if (items.length === 0) {
    issues.push(issue("items_required", "items"));
  } else if (items.length > MAX_ITEMS) {
    issues.push(issue("too_many_items", "items"));
  } else {
    items.forEach((line, index) => {
      issues.push(...validateInvoiceLineInput(line, index));
    });
    if (issues.every((entry) => entry.severity !== "error")) {
      try {
        calculateInvoiceTotals(items, input.withholdingRates ?? {});
      } catch (error) {
        if (error instanceof DianError) {
          issues.push(issue(error.code, "items"));
        } else {
          issues.push(issue("invalid_totals", "items"));
        }
      }
    }
  }
  return issues;
}

export interface InvoiceIssueSubject
  extends Partial<
    Pick<
      DianInvoiceRow,
      | "document_type"
      | "status"
      | "issue_date"
      | "notes"
      | "referred_invoice_id"
      | "referred_cufe"
      | "credit_note_reason"
      | "withholding_rates"
      | "subtotal_cents"
      | "discounts_cents"
      | "iva_cents"
      | "inc_cents"
      | "ica_cents"
      | "tax_total_cents"
      | "withholding_income_cents"
      | "withholding_iva_cents"
      | "withholding_ica_cents"
      | "withholding_total_cents"
      | "total_cents"
    >
  > {
  currency?: string;
}

export interface InvoiceIssueOptions {
  referredInvoice?: {
    status?: string;
    document_type?: DianDocumentType;
    total_cents?: number;
  } | null;
}

export interface IssueInvoiceSubjectConfig extends ConfigValidationInput {
  status?: DianConfigRow["status"];
  environment?: DianConfigRow["environment"];
  certificate_enc?: string | null;
  certificate_expires_at?: string | null;
}

function dateOnlyInBogota(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function validateInvoiceForIssue(
  invoice: InvoiceIssueSubject,
  items: readonly InvoiceLineInput[] | null | undefined,
  config: IssueInvoiceSubjectConfig | null | undefined,
  profile: ContactProfileValidationInput | null | undefined,
  now: Date = new Date(),
  options: InvoiceIssueOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (
    invoice.document_type !== undefined &&
    invoice.document_type !== "invoice" &&
    invoice.document_type !== "credit_note"
  ) {
    issues.push(issue("invalid_document_type", "document_type"));
  }
  if (invoice.currency !== undefined && invoice.currency !== "COP") {
    issues.push(issue("currency_unsupported", "currency"));
  }
  if (invoice.issue_date !== undefined && !isValidIsoDate(invoice.issue_date)) {
    issues.push(issue("invalid_date", "issue_date"));
  }
  if (invoice.notes !== undefined && invoice.notes !== null) {
    if (!isNullableString(invoice.notes) || invoice.notes.length > 1000) {
      issues.push(issue("notes_too_long", "notes"));
    }
  }
  if (
    invoice.credit_note_reason !== undefined &&
    invoice.credit_note_reason !== null &&
    invoice.credit_note_reason.length > 500
  ) {
    issues.push(issue("credit_note_reason_too_long", "credit_note_reason"));
  }

  if (invoice.document_type === "credit_note") {
    if (
      !isNonEmptyString(invoice.referred_invoice_id) ||
      !isNonEmptyString(invoice.referred_cufe)
    ) {
      issues.push(
        issue("credit_note_requires_accepted_invoice", "referred_invoice_id"),
      );
    } else if (!/^[0-9a-f]{96}$/.test(invoice.referred_cufe.trim())) {
      issues.push(issue("invalid_cufe", "referred_cufe"));
    }
    if (options.referredInvoice) {
      if (
        options.referredInvoice.status !== "accepted" ||
        options.referredInvoice.document_type !== "invoice"
      ) {
        issues.push(
          issue("credit_note_requires_accepted_invoice", "referred_invoice_id"),
        );
      } else if (
        typeof options.referredInvoice.total_cents === "number" &&
        typeof invoice.total_cents === "number" &&
        invoice.total_cents > options.referredInvoice.total_cents
      ) {
        issues.push(issue("credit_note_exceeds_original", "total_cents"));
      }
    }
  }

  if (!config) {
    issues.push(issue("config_not_ready", "config"));
  } else {
    const configIssues = validateConfigForValidation(config);
    issues.push(...configIssues);
    if (configIssues.some((entry) => entry.severity === "error")) {
      issues.push(issue("config_not_ready", "config"));
    }
    const status = config.status;
    const environment = config.environment;
    if (status === "draft" || status === "suspended" || !status) {
      issues.push(issue("config_not_ready", "status"));
    } else if (environment === "prod") {
      if (status !== "ready") {
        issues.push(issue("environment_prod_requires_ready", "status"));
      }
      if (!isNonEmptyString(config.certificate_expires_at)) {
        issues.push(issue("certificate_missing", "certificate_expires_at"));
      }
    } else if (environment === "test") {
      if (status !== "validated" && status !== "ready") {
        issues.push(issue("config_not_ready", "status"));
      }
    } else {
      issues.push(issue("config_not_ready", "environment"));
    }
    if (isNonEmptyString(config.certificate_expires_at)) {
      const today = dateOnlyInBogota(now);
      if (config.certificate_expires_at.trim() < today) {
        issues.push(issue("certificate_expired", "certificate_expires_at"));
      }
    }
  }

  const profileIssues = validateContactProfile(profile);
  issues.push(...profileIssues);

  const safeItems = items ?? [];
  if (safeItems.length === 0) {
    issues.push(issue("items_required", "items"));
  } else if (safeItems.length > MAX_ITEMS) {
    issues.push(issue("too_many_items", "items"));
  } else {
    let itemsValid = true;
    safeItems.forEach((line, index) => {
      const lineIssues = validateInvoiceLineInput(line, index);
      if (lineIssues.length > 0) itemsValid = false;
      issues.push(...lineIssues);
    });
    if (itemsValid) {
      try {
        const calculation = calculateInvoiceTotals(
          safeItems,
          invoice.withholding_rates ?? {},
        );
        const actual: Partial<InvoiceTotals> = {};
        if (invoice.subtotal_cents !== undefined) {
          actual.subtotalCents = invoice.subtotal_cents;
        }
        if (invoice.discounts_cents !== undefined) {
          actual.discountsCents = invoice.discounts_cents;
        }
        if (invoice.iva_cents !== undefined) actual.ivaCents = invoice.iva_cents;
        if (invoice.inc_cents !== undefined) actual.incCents = invoice.inc_cents;
        if (invoice.ica_cents !== undefined) actual.icaCents = invoice.ica_cents;
        if (invoice.tax_total_cents !== undefined) {
          actual.taxTotalCents = invoice.tax_total_cents;
        }
        if (invoice.withholding_income_cents !== undefined) {
          actual.withholdingIncomeCents = invoice.withholding_income_cents;
        }
        if (invoice.withholding_iva_cents !== undefined) {
          actual.withholdingIvaCents = invoice.withholding_iva_cents;
        }
        if (invoice.withholding_ica_cents !== undefined) {
          actual.withholdingIcaCents = invoice.withholding_ica_cents;
        }
        if (invoice.withholding_total_cents !== undefined) {
          actual.withholdingTotalCents = invoice.withholding_total_cents;
        }
        if (invoice.total_cents !== undefined) {
          actual.totalCents = invoice.total_cents;
        }
        if (Object.keys(actual).length > 0) {
          const filled: InvoiceTotals = {
            ...calculation.totals,
            ...actual,
          };
          issues.push(...validateTotals(filled, calculation.totals));
        }
      } catch (error) {
        if (error instanceof DianError) {
          issues.push(issue(error.code, "items"));
        } else {
          issues.push(issue("invalid_totals", "items"));
        }
      }
    }
  }

  return issues;
}

export function validationReport(issues: ValidationIssue[]): ValidationReport {
  const errors = issues.filter((entry) => entry.severity === "error").length;
  const warnings = issues.filter((entry) => entry.severity === "warning").length;
  const info = issues.filter((entry) => entry.severity === "info").length;
  return {
    ok: errors === 0,
    issues,
    summary: { errors, warnings, info },
  };
}

export function hasValidationErrors(issues: ValidationIssue[]): boolean {
  return issues.some((entry) => entry.severity === "error");
}

export type TaxType = DianTaxType;
