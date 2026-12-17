// ============================================================
// dian/types.ts — shared enums, row shapes, DTOs and typed errors
// for the DIAN electronic invoicing module.
//
// Pure types/constants; no runtime imports from client bundles.
// Secrets/certificates NEVER belong in these DTOs (only has* flags).
// ============================================================

export const DIAN_ENVIRONMENTS = ["test", "prod"] as const;
export type DianEnvironment = (typeof DIAN_ENVIRONMENTS)[number];

export const DIAN_CONFIG_STATUSES = [
  "draft",
  "validated",
  "ready",
  "suspended",
] as const;
export type DianConfigStatus = (typeof DIAN_CONFIG_STATUSES)[number];

export const DIAN_INVOICE_STATUSES = [
  "draft",
  "queued",
  "submitted",
  "accepted",
  "rejected",
  "cancelled",
  "failed",
] as const;
export type DianInvoiceStatus = (typeof DIAN_INVOICE_STATUSES)[number];

export const DIAN_DOCUMENT_TYPES = ["invoice", "credit_note"] as const;
export type DianDocumentType = (typeof DIAN_DOCUMENT_TYPES)[number];

export const DIAN_TAX_TYPES = [
  "iva",
  "inc",
  "ica",
  "exempt",
  "excluded",
] as const;
export type DianTaxType = (typeof DIAN_TAX_TYPES)[number];

export const DIAN_PROVIDER_NAMES = [
  "matias",
  "gravamenex",
  "alanube",
] as const;
export type DianProviderName = (typeof DIAN_PROVIDER_NAMES)[number];

export const DIAN_INVOICE_SOURCES = [
  "manual",
  "deal",
  "contact",
  "ai_draft",
  "api",
] as const;
export type DianInvoiceSource = (typeof DIAN_INVOICE_SOURCES)[number];

export const DIAN_OUTBOX_JOB_TYPES = [
  "issue_invoice",
  "issue_credit_note",
  "fetch_documents",
  "refresh_status",
  "reconcile_uncertain",
  "send_whatsapp",
  "send_email",
] as const;
export type DianOutboxJobType = (typeof DIAN_OUTBOX_JOB_TYPES)[number];

export const DIAN_OUTBOX_STATUSES = [
  "pending",
  "processing",
  "done",
  "failed",
  "cancelled",
] as const;
export type DianOutboxStatus = (typeof DIAN_OUTBOX_STATUSES)[number];

export const DIAN_DOC_TYPES = [
  "13",
  "22",
  "31",
  "41",
  "42",
  "47",
  "48",
  "50",
  "91",
] as const;
export type DianDocType = (typeof DIAN_DOC_TYPES)[number];

export const DIAN_IVA_RATES_BP = [0, 500, 1900] as const;

export type ValidationSeverity = "error" | "warning" | "info";

export interface ValidationIssue {
  code: string;
  severity: ValidationSeverity;
  field?: string;
  messageKey?: string;
}

export interface ValidationReport {
  ok: boolean;
  issues: ValidationIssue[];
  summary: {
    errors: number;
    warnings: number;
    info: number;
  };
}

export interface DianErrorOptions {
  transient?: boolean;
  ambiguous?: boolean;
  httpStatus?: number | null;
  providerCode?: string | null;
  issues?: ValidationIssue[];
}

export class DianError extends Error {
  readonly code: string;
  readonly transient: boolean;
  readonly ambiguous: boolean;
  readonly httpStatus: number | null;
  readonly providerCode: string | null;
  readonly issues?: ValidationIssue[];

  constructor(
    code: string,
    message?: string,
    options: DianErrorOptions = {},
  ) {
    super(message ?? code);
    this.name = "DianError";
    this.code = code;
    this.transient = options.transient === true;
    this.ambiguous = options.ambiguous === true;
    this.httpStatus = options.httpStatus ?? null;
    this.providerCode = options.providerCode ?? null;
    this.issues = options.issues;
  }
}

export interface DianWithholdingRates {
  incomeBp?: number;
  ivaBp?: number;
  icaBp?: number;
}

export interface DianConfigRow {
  id: string;
  account_id: string;
  provider: DianProviderName;
  environment: DianEnvironment;
  status: DianConfigStatus;
  legal_name: string | null;
  trade_name: string | null;
  organization_type: string | null;
  document_type_issuer: string;
  nit: string | null;
  dv: string | null;
  tax_level_code: string | null;
  tax_responsibilities: string[];
  municipality_code: string | null;
  municipality_name: string | null;
  department_name: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  prefix: string | null;
  range_from: number | null;
  range_to: number | null;
  resolution_number: string | null;
  resolution_date: string | null;
  provider_account_ref: string | null;
  software_id: string | null;
  provider_token_enc: string | null;
  provider_webhook_secret_enc: string | null;
  software_pin_enc: string | null;
  certificate_enc: string | null;
  certificate_password_enc: string | null;
  certificate_subject: string | null;
  certificate_expires_at: string | null;
  validated_at: string | null;
  provider_verified_at: string | null;
  test_set_completed_at: string | null;
  ready_at: string | null;
  suspended_at: string | null;
  suspended_reason: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Safe public view — NEVER carries plaintext or ciphertext secrets. */
export interface DianConfigView {
  id: string;
  accountId: string;
  provider: DianProviderName;
  environment: DianEnvironment;
  status: DianConfigStatus;
  legalName: string | null;
  tradeName: string | null;
  organizationType: string | null;
  documentTypeIssuer: string;
  nit: string | null;
  dv: string | null;
  taxLevelCode: string | null;
  taxResponsibilities: string[];
  municipalityCode: string | null;
  municipalityName: string | null;
  departmentName: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  prefix: string | null;
  rangeFrom: number | null;
  rangeTo: number | null;
  resolutionNumber: string | null;
  resolutionDate: string | null;
  providerAccountRef: string | null;
  softwareId: string | null;
  certificateSubject: string | null;
  certificateExpiresAt: string | null;
  hasProviderToken: boolean;
  hasProviderWebhookSecret: boolean;
  hasSoftwarePin: boolean;
  hasCertificate: boolean;
  hasCertificatePassword: boolean;
  validatedAt: string | null;
  providerVerifiedAt: string | null;
  testSetCompletedAt: string | null;
  readyAt: string | null;
  suspendedAt: string | null;
  suspendedReason: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DianContactProfileRow {
  id: string;
  account_id: string;
  contact_id: string;
  doc_type: DianDocType;
  doc_number: string;
  dv: string | null;
  organization_type: string | null;
  tax_level_code: string | null;
  tax_responsibilities: string[];
  municipality_code: string | null;
  municipality_name: string | null;
  department_name: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  country_code: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface DianInvoiceRow {
  id: string;
  account_id: string;
  document_type: DianDocumentType;
  status: DianInvoiceStatus;
  contact_id: string | null;
  deal_id: string | null;
  conversation_id: string | null;
  payment_link_id: string | null;
  referred_invoice_id: string | null;
  referred_cufe: string | null;
  credit_note_reason: string | null;
  prefix: string | null;
  number: number | null;
  issue_date: string;
  currency: "COP";
  subtotal_cents: number;
  discounts_cents: number;
  iva_cents: number;
  inc_cents: number;
  ica_cents: number;
  tax_total_cents: number;
  withholding_income_cents: number;
  withholding_iva_cents: number;
  withholding_ica_cents: number;
  withholding_total_cents: number;
  total_cents: number;
  withholding_rates: DianWithholdingRates;
  notes: string | null;
  source: DianInvoiceSource;
  idempotency_key: string;
  created_by: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  provider: DianProviderName | null;
  provider_environment: DianEnvironment | null;
  provider_document_id: string | null;
  cufe: string | null;
  qr_url: string | null;
  provider_response: Record<string, unknown>;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  submitted_at: string | null;
  accepted_at: string | null;
  rejected_at: string | null;
  cancelled_at: string | null;
  next_attempt_at: string | null;
  xml_path: string | null;
  pdf_path: string | null;
  xml_sha256: string | null;
  pdf_sha256: string | null;
  documents_stored_at: string | null;
  retention_until: string;
  created_at: string;
  updated_at: string;
}

export interface DianInvoiceItemRow {
  id: string;
  account_id: string;
  invoice_id: string;
  line_number: number;
  description: string;
  item_code: string | null;
  unit_code: string;
  quantity_micros: number;
  unit_price_cents: number;
  gross_cents: number;
  discount_cents: number;
  tax_base_cents: number;
  tax_type: DianTaxType;
  tax_rate_bp: number;
  tax_cents: number;
  line_total_cents: number;
}

export interface DianEventRow {
  id: string;
  account_id: string;
  invoice_id: string | null;
  event_type: string;
  provider_event_id: string | null;
  payload: Record<string, unknown>;
  signature_verified: boolean;
  processed_at: string | null;
  processing_error: string | null;
  created_at: string;
}

export interface DianOutboxRow {
  id: string;
  account_id: string;
  invoice_id: string | null;
  job_type: DianOutboxJobType;
  dedupe_key: string | null;
  payload: Record<string, unknown>;
  status: DianOutboxStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  locked_at: string | null;
  locked_by: string | null;
  lease_until: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Aggregate returned by domain read/create helpers. */
export interface DianInvoiceWithItems {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
}

export interface DianSecrets {
  provider: DianProviderName;
  environment: DianEnvironment;
  status: DianConfigStatus;
  providerAccountRef: string | null;
  softwareId: string | null;
  providerToken: string | null;
  providerWebhookSecret: string | null;
  softwarePin: string | null;
  certificateBase64: string | null;
  certificatePassword: string | null;
  certificateSubject: string | null;
  certificateExpiresAt: string | null;
}
