// ============================================================
// parser/types.ts — shared enums, canonical document DTOs and
// validation/persistence row shapes for the document parser.
//
// Server-only domain types. No runtime imports from client bundles.
// ============================================================

export const PARSER_STATUSES = [
  "queued",
  "processing",
  "parsed",
  "needs_review",
  "approved",
  "exported",
  "failed",
] as const;
export type ParserStatus = (typeof PARSER_STATUSES)[number];

export const PARSER_INPUT_KINDS = ["xml", "zip", "pdf", "image"] as const;
export type ParserInputKind = (typeof PARSER_INPUT_KINDS)[number];

export const PARSER_DOC_TYPES = [
  "invoice",
  "credit_note",
  "debit_note",
  "attached_document",
  "other",
] as const;
export type ParserDocType = (typeof PARSER_DOC_TYPES)[number];

export const PARSER_EXTRACTION_METHODS = [
  "xml",
  "llm_text",
  "llm_vision",
] as const;
export type ParserExtractionMethod =
  (typeof PARSER_EXTRACTION_METHODS)[number];

export const PARSER_SOURCE_CHANNELS = ["web_upload", "whatsapp_media"] as const;
export type ParserSourceChannel = (typeof PARSER_SOURCE_CHANNELS)[number];

export type ParserErrorCode =
  | "empty"
  | "too_large"
  | "unsupported_type"
  | "xml_unsafe"
  | "xml_invalid"
  | "xml_unsupported_root"
  | "zip_invalid"
  | "zip_limit"
  | "zip_unsafe_path"
  | "zip_encrypted"
  | "zip_unsupported"
  | "zip_no_xml"
  | "zip_multiple_xml_unsupported"
  | "pdf_no_text"
  | "pdf_invalid"
  | "llm_invalid_json"
  | "llm_missing_fields"
  | "ai_unavailable"
  | "ai_vision_unavailable"
  | "storage_error"
  | "invalid_path"
  | "duplicate_cufe"
  | "extraction_failed";

export class ParserError extends Error {
  readonly code: ParserErrorCode | string;
  readonly transient: boolean;

  constructor(
    code: ParserErrorCode | string,
    message?: string,
    options: { transient?: boolean } = {},
  ) {
    super(message ?? code);
    this.name = "ParserError";
    this.code = code;
    this.transient = options.transient === true;
  }
}

export interface CanonicalParty {
  name: string | null;
  id_type: string | null;
  id_number: string | null;
  check_digit: string | null;
  address: string | null;
  city: string | null;
  department: string | null;
  country: string | null;
  tax_level_code: string | null;
  tax_scheme: string | null;
}

export interface CanonicalTax {
  code: string | null;
  name: string | null;
  rate: string | null;
  base: string | null;
  amount: string;
}

export interface CanonicalLine {
  line_number: number;
  description: string;
  item_code: string | null;
  unit_code: string | null;
  quantity: string;
  unit_price: string;
  discount_amount: string;
  charge_amount: string;
  tax_base: string;
  tax_rate: string;
  tax_amount: string;
  withholding_amount: string;
  line_total: string;
  tax_code: string | null;
  taxes: CanonicalTax[];
}

export interface CanonicalTotals {
  line_extension: string | null;
  tax_exclusive: string | null;
  tax_inclusive: string | null;
  allowance_total: string;
  charge_total: string;
  prepaid_amount: string;
  payable_amount: string | null;
}

export interface CanonicalPaymentMeans {
  code: string | null;
  name: string | null;
}

export interface CanonicalPaymentTerms {
  id: string | null;
  due_date: string | null;
  note: string | null;
}

export interface CanonicalDiscrepancyResponse {
  code: string | null;
  description: string | null;
}

export interface CanonicalDocument {
  document_type: ParserDocType;
  ubl_version: string | null;
  customization_id: string | null;
  invoice_type_code: string | null;
  prefix: string | null;
  number: string | null;
  issue_date: string | null;
  issue_time: string | null;
  cufe: string | null;
  currency: string | null;
  supplier: CanonicalParty | null;
  customer: CanonicalParty | null;
  totals: CanonicalTotals;
  taxes: CanonicalTax[];
  withholdings: CanonicalTax[];
  lines: CanonicalLine[];
  payment_means: CanonicalPaymentMeans[];
  payment_terms: CanonicalPaymentTerms | null;
  referenced_invoice: string | null;
  referenced_cufe: string | null;
  discrepancy_response: CanonicalDiscrepancyResponse | null;
  notes: string[];
}

/**
 * Canonical payment receipt extracted from a bank transfer proof
 * (purpose = 'payment_receipt'). Amounts are decimal strings — never
 * JS floats — and convert to integer cents via parser/money helpers.
 */
export interface CanonicalReceipt {
  amount: string | null;
  currency: string | null;
  paid_at: string | null;
  reference: string | null;
  sender_name: string | null;
  recipient_name: string | null;
  recipient_account_last4: string | null;
  bank_name: string | null;
}

export type ParserExtracted = CanonicalDocument | CanonicalReceipt;

export function isCanonicalReceipt(
  value: ParserExtracted | null | undefined,
): value is CanonicalReceipt {
  return (
    typeof value === "object" &&
    value !== null &&
    !("document_type" in value) &&
    "amount" in value
  );
}

export type ValidationSeverity = "error" | "warning" | "info";

export interface ValidationIssue {
  code: string;
  severity: ValidationSeverity;
  field?: string;
  messageKey?: string;
}

export interface ValidationCheck {
  code: string;
  label: string;
  ok: boolean;
  expected?: string;
  actual?: string;
  tolerance?: string;
}

export interface ValidationReport {
  ok: boolean;
  checks: ValidationCheck[];
  issues: ValidationIssue[];
  summary: {
    errors: number;
    warnings: number;
    info: number;
  };
}

export interface ParserDocumentRow {
  id: string;
  account_id: string;
  source_channel: ParserSourceChannel;
  input_kind: ParserInputKind;
  doc_type: ParserDocType | null;
  status: ParserStatus;
  purpose: "parser" | "payment_receipt";
  payment_request_id: string | null;
  contact_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  uploaded_by: string | null;
  storage_bucket: string;
  storage_path: string;
  original_filename: string | null;
  declared_mime: string | null;
  detected_mime: string | null;
  size_bytes: number;
  sha256: string | null;
  extraction_method: ParserExtractionMethod | null;
  provider: string | null;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number | null;
  cost_cop: number | null;
  usd_cop_rate: number | null;
  cufe: string | null;
  extracted: ParserExtracted | null;
  validation: ValidationReport | null;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  attempts: number;
  error_code: string | null;
  error_message: string | null;
  next_attempt_at: string;
  locked_at: string | null;
  locked_by: string | null;
  lease_until: string | null;
  retention_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface ParserDocumentLineRow {
  id: string;
  account_id: string;
  document_id: string;
  line_number: number;
  description: string;
  item_code: string | null;
  unit_code: string | null;
  quantity: number;
  unit_price: number;
  discount_amount: number;
  charge_amount: number;
  tax_base: number;
  tax_rate: number;
  tax_amount: number;
  withholding_amount: number;
  line_total: number;
  tax_code: string | null;
  taxes: CanonicalTax[] | null;
}

export interface ParserExportRow {
  id: string;
  account_id: string;
  created_by: string | null;
  format: "csv" | "xlsx";
  filters: Record<string, unknown>;
  status: "completed" | "failed";
  file_name: string;
  storage_path: string;
  size_bytes: number;
  row_count: number;
  document_count: number;
  expires_at: string | null;
  created_at: string;
}
