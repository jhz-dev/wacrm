// ============================================================
// dian/client.ts — browser-safe fetch/format helpers for the DIAN
// dashboard APIs (/api/dian/*).
//
// Client components never import server-only DIAN modules (config,
// gate, invoices, api, provider, worker…). This module only depends
// on pure domain helpers (types/money/tax) and fetch DTOs. Errors are
// normalized to DianApiError carrying HTTP status, stable code and
// optional validation issues.
// ============================================================

import {
  parseDecimalToCents,
  parseQuantityToMicros,
  rateBpFromPercent,
} from "./money";
import { displayNumber } from "./numbering";
import { calculateInvoiceTotals, type InvoiceTotals } from "./tax";
import {
  DIAN_CONFIG_STATUSES,
  DIAN_DOCUMENT_TYPES,
  DIAN_DOC_TYPES,
  DIAN_ENVIRONMENTS,
  DIAN_INVOICE_STATUSES,
  DIAN_PROVIDER_NAMES,
  DIAN_TAX_TYPES,
  DianError,
  type DianConfigStatus,
  type DianConfigView,
  type DianContactProfileRow,
  type DianDocumentType,
  type DianDocType,
  type DianEnvironment,
  type DianEventRow,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
  type DianInvoiceStatus,
  type DianInvoiceWithItems,
  type DianProviderName,
  type DianTaxType,
  type DianWithholdingRates,
} from "./types";

export {
  DIAN_CONFIG_STATUSES,
  DIAN_DOCUMENT_TYPES,
  DIAN_DOC_TYPES,
  DIAN_ENVIRONMENTS,
  DIAN_INVOICE_STATUSES,
  DIAN_PROVIDER_NAMES,
  DIAN_TAX_TYPES,
};
export type {
  DianConfigStatus,
  DianConfigView,
  DianContactProfileRow,
  DianDocumentType,
  DianDocType,
  DianEnvironment,
  DianEventRow,
  DianInvoiceItemRow,
  DianInvoiceRow,
  DianInvoiceStatus,
  DianInvoiceWithItems,
  DianProviderName,
  DianTaxType,
  DianWithholdingRates,
};

export const DIAN_POLL_INTERVAL_MS = 3000;

export const DIAN_FILE_KINDS = ["xml", "pdf"] as const;
export type DianFileKind = (typeof DIAN_FILE_KINDS)[number];

export const DIAN_ERROR_CODES = [
  "network_error",
  "invalid_body",
  "invalid_config",
  "invalid_secret",
  "invalid_provider",
  "invalid_environment",
  "invalid_doc_type",
  "invalid_doc_number",
  "invalid_nit",
  "invalid_dv",
  "invalid_email",
  "invalid_municipality",
  "invalid_prefix",
  "prefix_missing",
  "invalid_range",
  "invalid_date",
  "invalid_country",
  "invalid_contact_profile",
  "invalid_certificate",
  "invalid_certificate_type",
  "invalid_idempotency_key",
  "invalid_description",
  "invalid_item_code",
  "invalid_unit_code",
  "invalid_quantity",
  "invalid_amount",
  "invalid_discount",
  "invalid_tax_type",
  "invalid_tax_rate",
  "invalid_withholding_rate",
  "negative_total",
  "amount_overflow",
  "items_required",
  "too_many_items",
  "notes_too_long",
  "currency_unsupported",
  "invalid_source",
  "invalid_document_type",
  "unsupported_document_type",
  "confirmation_required",
  "invalid_filters",
  "invalid_id",
  "invalid_kind",
  "invalid_actor",
  "certificate_too_large",
  "too_large",
  "payload_too_large",
  "not_found",
  "invoice_not_found",
  "contact_not_found",
  "profile_not_found",
  "config_not_found",
  "admin_required",
  "module_disabled",
  "invalid_status",
  "invoice_not_draft",
  "config_not_ready",
  "config_incomplete",
  "environment_prod_required",
  "environment_prod_requires_ready",
  "certificate_missing",
  "certificate_expired",
  "provider_not_verified",
  "test_set_required",
  "contact_profile_incomplete",
  "total_mismatch",
  "invalid_total",
  "invalid_totals",
  "retry_not_allowed",
  "submission_uncertain_requires_reconcile",
  "provider_not_supported",
  "not_configured",
  "provider_not_configured",
  "credit_note_requires_accepted_invoice",
  "credit_note_exceeds_original",
  "credit_note_reason_required",
  "credit_note_reason_too_long",
  "not_ready",
  "email_not_configured",
  "whatsapp_not_configured",
  "outside_window",
  "send_failed",
  "email_send_failed",
  "email_rejected",
  "invalid_channel",
  "invalid_cufe",
  "missing_cufe",
  "storage_error",
  "invoice_read_failed",
  "invoice_create_failed",
  "invoice_update_failed",
  "confirm_failed",
  "config_read_failed",
  "config_write_failed",
  "profile_read_failed",
  "profile_write_failed",
  "profile_delete_failed",
  "outbox_read_failed",
  "outbox_write_failed",
  "contact_lookup_failed",
  "deal_lookup_failed",
  "deal_not_found",
  "conversation_not_found",
  "payment_link_not_found",
  "invalid_account",
] as const;

export type DianErrorCode = (typeof DIAN_ERROR_CODES)[number];

const DIAN_ERROR_CODE_SET: ReadonlySet<string> = new Set(DIAN_ERROR_CODES);

export const DIAN_EVENT_TYPES = [
  "draft_created",
  "draft_updated",
  "confirmed",
  "submitted",
  "accepted",
  "rejected",
  "failed",
  "retry_requested",
  "reconcile_requested",
  "submission_uncertain",
  "docs_stored",
  "docs_failed",
  "delivery_queued",
  "delivery_sent",
  "delivery_failed",
  "webhook_received",
  "provider_verified",
  "config_updated",
] as const;

const DIAN_EVENT_TYPE_SET: ReadonlySet<string> = new Set(DIAN_EVENT_TYPES);

export function dianEventKey(eventType: string): string | null {
  if (!DIAN_EVENT_TYPE_SET.has(eventType)) return null;
  return `events.${eventType}`;
}

export interface DianValidationIssue {
  code: string;
  field?: string | null;
  severity?: string;
}

export class DianApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly issues: DianValidationIssue[];

  constructor(
    status: number,
    code: string | null,
    message: string,
    issues: DianValidationIssue[] = [],
  ) {
    super(message);
    this.name = "DianApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export function dianErrorKey(code: string | null | undefined): string | null {
  if (!code || !DIAN_ERROR_CODE_SET.has(code)) return null;
  return `errors.${code}`;
}

/** Localized message for a failed DIAN request. */
export type DianTranslator = (key: string) => string;

export function dianErrorMessage(
  err: unknown,
  t: DianTranslator,
  fallback: string,
): string {
  if (err instanceof DianApiError) {
    const key = dianErrorKey(err.code);
    if (key) {
      const text = t(key);
      if (text && !text.startsWith("Dian.")) return text;
    }
    if (err.message.trim() !== "") return err.message;
  }
  return fallback;
}

export function dianIssueMessage(
  issue: DianValidationIssue,
  t: DianTranslator,
  fallback: string,
): string {
  const key = dianErrorKey(issue.code);
  if (key) {
    const text = t(key);
    if (text && !text.startsWith("Dian.")) return text;
  }
  return fallback;
}

function parseIssues(body: Record<string, unknown> | null): DianValidationIssue[] {
  if (!body || !Array.isArray(body.issues)) return [];
  const issues: DianValidationIssue[] = [];
  for (const entry of body.issues) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.code !== "string") continue;
    issues.push({
      code: record.code,
      field: typeof record.field === "string" ? record.field : null,
      severity:
        typeof record.severity === "string" ? record.severity : undefined,
    });
  }
  return issues;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const isFormData =
    typeof FormData !== "undefined" && init?.body instanceof FormData;
  if (init?.body !== undefined && !isFormData && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers, cache: "no-store" });
  } catch {
    throw new DianApiError(0, "network_error", "");
  }

  let data: unknown = null;
  try {
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const body =
      data && typeof data === "object"
        ? (data as Record<string, unknown>)
        : null;
    const message =
      body && typeof body.error === "string" ? body.error : "";
    const code = body && typeof body.code === "string" ? body.code : null;
    throw new DianApiError(res.status, code, message, parseIssues(body));
  }

  return data as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

// ------------------------------------------------------------
// Config / certificate
// ------------------------------------------------------------

export interface DianConfigPatchInput {
  provider?: DianProviderName;
  environment?: DianEnvironment;
  legalName?: string | null;
  tradeName?: string | null;
  organizationType?: string | null;
  documentTypeIssuer?: string;
  nit?: string | null;
  dv?: string | null;
  taxLevelCode?: string | null;
  taxResponsibilities?: string[];
  municipalityCode?: string | null;
  municipalityName?: string | null;
  departmentName?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  prefix?: string | null;
  rangeFrom?: number | null;
  rangeTo?: number | null;
  resolutionNumber?: string | null;
  resolutionDate?: string | null;
  providerAccountRef?: string | null;
  softwareId?: string | null;
  providerToken?: string;
  providerWebhookSecret?: string;
  softwarePin?: string;
}

export interface DianConfigFormValues {
  provider: DianProviderName;
  environment: DianEnvironment;
  legalName: string;
  tradeName: string;
  organizationType: string;
  documentTypeIssuer: DianDocType;
  nit: string;
  dv: string;
  taxLevelCode: string;
  taxResponsibilities: string;
  municipalityCode: string;
  municipalityName: string;
  departmentName: string;
  address: string;
  email: string;
  phone: string;
  prefix: string;
  rangeFrom: string;
  rangeTo: string;
  resolutionNumber: string;
  resolutionDate: string;
  providerAccountRef: string;
  softwareId: string;
  providerToken: string;
  providerWebhookSecret: string;
  softwarePin: string;
}

export function emptyDianConfigFormValues(): DianConfigFormValues {
  return {
    provider: "matias",
    environment: "test",
    legalName: "",
    tradeName: "",
    organizationType: "",
    documentTypeIssuer: "31",
    nit: "",
    dv: "",
    taxLevelCode: "",
    taxResponsibilities: "",
    municipalityCode: "",
    municipalityName: "",
    departmentName: "",
    address: "",
    email: "",
    phone: "",
    prefix: "",
    rangeFrom: "",
    rangeTo: "",
    resolutionNumber: "",
    resolutionDate: "",
    providerAccountRef: "",
    softwareId: "",
    providerToken: "",
    providerWebhookSecret: "",
    softwarePin: "",
  };
}

export function dianConfigFormFromView(
  config: DianConfigView | null,
): DianConfigFormValues {
  const empty = emptyDianConfigFormValues();
  if (!config) return empty;
  return {
    ...empty,
    provider: config.provider,
    environment: config.environment,
    legalName: config.legalName ?? "",
    tradeName: config.tradeName ?? "",
    organizationType: config.organizationType ?? "",
    documentTypeIssuer: (config.documentTypeIssuer || "31") as DianDocType,
    nit: config.nit ?? "",
    dv: config.dv ?? "",
    taxLevelCode: config.taxLevelCode ?? "",
    taxResponsibilities: config.taxResponsibilities.join(", "),
    municipalityCode: config.municipalityCode ?? "",
    municipalityName: config.municipalityName ?? "",
    departmentName: config.departmentName ?? "",
    address: config.address ?? "",
    email: config.email ?? "",
    phone: config.phone ?? "",
    prefix: config.prefix ?? "",
    rangeFrom: config.rangeFrom !== null ? String(config.rangeFrom) : "",
    rangeTo: config.rangeTo !== null ? String(config.rangeTo) : "",
    resolutionNumber: config.resolutionNumber ?? "",
    resolutionDate: config.resolutionDate ?? "",
    providerAccountRef: config.providerAccountRef ?? "",
    softwareId: config.softwareId ?? "",
    providerToken: "",
    providerWebhookSecret: "",
    softwarePin: "",
  };
}

function parseResponsibilities(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function parsePositiveIntField(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, value: parsed };
}

/**
 * Build the admin PATCH payload. Secrets are only included when the
 * user typed a new value — omitted secrets are preserved server-side.
 * Empty nullable fields are sent as null so the form can clear them.
 */
export function buildDianConfigPatch(
  values: DianConfigFormValues,
):
  | { ok: true; patch: DianConfigPatchInput }
  | { ok: false; code: string } {
  const rangeFrom = parsePositiveIntField(values.rangeFrom);
  const rangeTo = parsePositiveIntField(values.rangeTo);
  if (!rangeFrom.ok || !rangeTo.ok) {
    return { ok: false, code: "invalid_range" };
  }
  if (
    rangeFrom.value !== null &&
    rangeTo.value !== null &&
    rangeTo.value < rangeFrom.value
  ) {
    return { ok: false, code: "invalid_range" };
  }
  const textOrNull = (value: string): string | null => {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  };
  const patch: DianConfigPatchInput = {
    provider: values.provider,
    environment: values.environment,
    documentTypeIssuer: values.documentTypeIssuer,
    legalName: textOrNull(values.legalName),
    tradeName: textOrNull(values.tradeName),
    organizationType: textOrNull(values.organizationType),
    nit: textOrNull(values.nit),
    dv: textOrNull(values.dv),
    taxLevelCode: textOrNull(values.taxLevelCode),
    taxResponsibilities: parseResponsibilities(values.taxResponsibilities),
    municipalityCode: textOrNull(values.municipalityCode),
    municipalityName: textOrNull(values.municipalityName),
    departmentName: textOrNull(values.departmentName),
    address: textOrNull(values.address),
    email: textOrNull(values.email),
    phone: textOrNull(values.phone),
    prefix: textOrNull(values.prefix),
    rangeFrom: rangeFrom.value,
    rangeTo: rangeTo.value,
    resolutionNumber: textOrNull(values.resolutionNumber),
    resolutionDate: textOrNull(values.resolutionDate),
    providerAccountRef: textOrNull(values.providerAccountRef),
    softwareId: textOrNull(values.softwareId),
  };
  const providerToken = values.providerToken.trim();
  if (providerToken !== "") patch.providerToken = providerToken;
  const providerWebhookSecret = values.providerWebhookSecret.trim();
  if (providerWebhookSecret !== "") {
    patch.providerWebhookSecret = providerWebhookSecret;
  }
  const softwarePin = values.softwarePin.trim();
  if (softwarePin !== "") patch.softwarePin = softwarePin;
  return { ok: true, patch };
}

export async function getDianConfig(): Promise<DianConfigView | null> {
  const data = await requestJson<{ config?: DianConfigView | null }>(
    "/api/dian/config",
  );
  return data.config ?? null;
}

export async function patchDianConfig(
  patch: DianConfigPatchInput,
): Promise<DianConfigView> {
  const data = await requestJson<{ config: DianConfigView }>(
    "/api/dian/config",
    { method: "PATCH", body: jsonBody(patch) },
  );
  return data.config;
}

export interface UploadDianCertificateInput {
  file: File;
  password: string;
  expiresAt?: string;
  subject?: string;
}

export async function uploadDianCertificate(
  input: UploadDianCertificateInput,
): Promise<DianConfigView> {
  const form = new FormData();
  form.append("file", input.file);
  form.append("password", input.password);
  if (input.expiresAt && input.expiresAt.trim() !== "") {
    form.append("expiresAt", input.expiresAt.trim());
  }
  if (input.subject && input.subject.trim() !== "") {
    form.append("subject", input.subject.trim());
  }
  const data = await requestJson<{ config: DianConfigView }>(
    "/api/dian/config/certificate",
    { method: "POST", body: form },
  );
  return data.config;
}

export interface TestDianConnectionResult {
  ok: boolean;
  error?: string;
  config?: DianConfigView;
}

export async function testDianConnection(): Promise<TestDianConnectionResult> {
  return requestJson<TestDianConnectionResult>(
    "/api/dian/config/test-connection",
    { method: "POST" },
  );
}

export async function markDianConfigReady(options?: {
  markTestSetCompleted?: boolean;
}): Promise<DianConfigView> {
  const data = await requestJson<{ config: DianConfigView }>(
    "/api/dian/config/ready",
    {
      method: "POST",
      body: jsonBody({
        markTestSetCompleted: options?.markTestSetCompleted === true,
      }),
    },
  );
  return data.config;
}

export async function suspendDianConfig(
  reason?: string | null,
): Promise<DianConfigView> {
  const trimmed = reason?.trim() ?? "";
  const data = await requestJson<{ config: DianConfigView }>(
    "/api/dian/config/suspend",
    {
      method: "POST",
      body: jsonBody(trimmed === "" ? {} : { reason: trimmed }),
    },
  );
  return data.config;
}

export function canTestDianConnection(
  config: DianConfigView | null,
): boolean {
  if (!config) return false;
  return (
    (config.status === "validated" || config.status === "ready") &&
    config.hasProviderToken
  );
}

export function canMarkDianConfigReady(config: DianConfigView | null): boolean {
  if (!config) return false;
  return (
    config.status === "validated" &&
    config.environment === "prod" &&
    config.providerVerifiedAt !== null
  );
}

// ------------------------------------------------------------
// Contact fiscal profiles
// ------------------------------------------------------------

export interface DianContactProfileInput {
  doc_type?: DianDocType;
  doc_number?: string;
  dv?: string | null;
  organization_type?: string | null;
  tax_level_code?: string | null;
  tax_responsibilities?: string[];
  municipality_code?: string | null;
  municipality_name?: string | null;
  department_name?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  country_code?: string;
}

export async function listDianContactProfiles(): Promise<
  DianContactProfileRow[]
> {
  const data = await requestJson<{ profiles?: DianContactProfileRow[] }>(
    "/api/dian/contact-profiles",
  );
  return Array.isArray(data.profiles) ? data.profiles : [];
}

export async function getDianContactProfile(
  contactId: string,
): Promise<DianContactProfileRow | null> {
  try {
    const data = await requestJson<{ profile?: DianContactProfileRow | null }>(
      `/api/dian/contact-profiles/${encodeURIComponent(contactId)}`,
    );
    return data.profile ?? null;
  } catch (err) {
    if (err instanceof DianApiError && err.status === 404) return null;
    throw err;
  }
}

export async function upsertDianContactProfile(
  contactId: string,
  input: DianContactProfileInput,
): Promise<DianContactProfileRow> {
  const data = await requestJson<{ profile: DianContactProfileRow }>(
    `/api/dian/contact-profiles/${encodeURIComponent(contactId)}`,
    { method: "PUT", body: jsonBody(input) },
  );
  return data.profile;
}

export interface DianContactProfileFormValues {
  docType: DianDocType;
  docNumber: string;
  dv: string;
  organizationType: string;
  taxLevelCode: string;
  taxResponsibilities: string;
  municipalityCode: string;
  municipalityName: string;
  departmentName: string;
  address: string;
  email: string;
  phone: string;
  countryCode: string;
}

export function emptyDianContactProfileFormValues(): DianContactProfileFormValues {
  return {
    docType: "31",
    docNumber: "",
    dv: "",
    organizationType: "",
    taxLevelCode: "",
    taxResponsibilities: "",
    municipalityCode: "",
    municipalityName: "",
    departmentName: "",
    address: "",
    email: "",
    phone: "",
    countryCode: "CO",
  };
}

export function dianContactProfileFormFromRow(
  profile: DianContactProfileRow | null,
): DianContactProfileFormValues {
  const empty = emptyDianContactProfileFormValues();
  if (!profile) return empty;
  return {
    docType: profile.doc_type,
    docNumber: profile.doc_number,
    dv: profile.dv ?? "",
    organizationType: profile.organization_type ?? "",
    taxLevelCode: profile.tax_level_code ?? "",
    taxResponsibilities: profile.tax_responsibilities.join(", "),
    municipalityCode: profile.municipality_code ?? "",
    municipalityName: profile.municipality_name ?? "",
    departmentName: profile.department_name ?? "",
    address: profile.address ?? "",
    email: profile.email ?? "",
    phone: profile.phone ?? "",
    countryCode: profile.country_code || "CO",
  };
}

export function buildDianContactProfileInput(
  values: DianContactProfileFormValues,
): DianContactProfileInput {
  const textOrNull = (value: string): string | null => {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  };
  return {
    doc_type: values.docType,
    doc_number: values.docNumber.trim(),
    dv: textOrNull(values.dv),
    organization_type: textOrNull(values.organizationType),
    tax_level_code: textOrNull(values.taxLevelCode),
    tax_responsibilities: parseResponsibilities(values.taxResponsibilities),
    municipality_code: textOrNull(values.municipalityCode),
    municipality_name: textOrNull(values.municipalityName),
    department_name: textOrNull(values.departmentName),
    address: textOrNull(values.address),
    email: textOrNull(values.email),
    phone: textOrNull(values.phone),
    country_code: values.countryCode.trim().toUpperCase() || "CO",
  };
}

// ------------------------------------------------------------
// Invoices
// ------------------------------------------------------------

export interface DianInvoiceListQuery {
  status?: DianInvoiceStatus | readonly DianInvoiceStatus[];
  documentType?: DianDocumentType;
  contactId?: string;
  dealId?: string;
  from?: string;
  to?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface DianInvoiceListPage {
  invoices: DianInvoiceRow[];
  limit: number;
  offset: number;
  next_offset: number | null;
}

export function buildDianInvoicesQuery(query: DianInvoiceListQuery = {}): string {
  const params = new URLSearchParams();
  if (Array.isArray(query.status)) {
    if (query.status.length > 0) params.set("status", query.status.join(","));
  } else if (typeof query.status === "string") {
    params.set("status", query.status);
  }
  if (query.documentType) params.set("document_type", query.documentType);
  if (query.contactId) params.set("contact_id", query.contactId);
  if (query.dealId) params.set("deal_id", query.dealId);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.q && query.q.trim() !== "") params.set("q", query.q.trim());
  if (query.limit) params.set("limit", String(query.limit));
  if (query.offset) params.set("offset", String(query.offset));
  return params.toString();
}

export async function listDianInvoices(
  query: DianInvoiceListQuery = {},
): Promise<DianInvoiceListPage> {
  const qs = buildDianInvoicesQuery(query);
  const data = await requestJson<Partial<DianInvoiceListPage>>(
    `/api/dian/invoices${qs ? `?${qs}` : ""}`,
  );
  return {
    invoices: Array.isArray(data.invoices) ? data.invoices : [],
    limit: typeof data.limit === "number" ? data.limit : 50,
    offset: typeof data.offset === "number" ? data.offset : 0,
    next_offset: typeof data.next_offset === "number" ? data.next_offset : null,
  };
}

export interface DianInvoiceConfigSummary {
  status: DianConfigStatus;
  environment: DianEnvironment;
  legalName: string | null;
  nit: string | null;
  dv: string | null;
}

export interface DianDeliveryCapabilities {
  emailConfigured: boolean;
}

export interface DianInvoiceDetail {
  invoice: DianInvoiceRow;
  items: DianInvoiceItemRow[];
  events: DianEventRow[];
  config?: DianInvoiceConfigSummary | null;
  delivery?: DianDeliveryCapabilities | null;
}

export async function getDianInvoice(id: string): Promise<DianInvoiceDetail> {
  const data = await requestJson<DianInvoiceDetail>(
    `/api/dian/invoices/${encodeURIComponent(id)}`,
  );
  return {
    invoice: data.invoice,
    items: Array.isArray(data.items) ? data.items : [],
    events: Array.isArray(data.events) ? data.events : [],
    config: data.config ?? null,
    delivery: data.delivery ?? null,
  };
}

export interface DianDraftItemInput {
  description: string;
  itemCode?: string | null;
  unitCode?: string | null;
  quantityMicros?: number;
  quantity?: string | number;
  unitPriceCents?: number;
  unitPrice?: string | number;
  discountCents?: number;
  taxType?: DianTaxType;
  taxRateBp?: number;
  taxRatePercent?: string | number;
}

export interface CreateDianInvoiceDraftInput {
  contactId?: string | null;
  dealId?: string | null;
  conversationId?: string | null;
  paymentLinkId?: string | null;
  documentType?: DianDocumentType;
  issueDate?: string;
  notes?: string | null;
  items: DianDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
  idempotencyKey: string;
  source?: "manual" | "deal" | "contact" | "ai_draft" | "api";
}

export interface UpdateDianInvoiceDraftInput {
  contactId?: string | null;
  dealId?: string | null;
  conversationId?: string | null;
  issueDate?: string;
  notes?: string | null;
  items?: DianDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
}

export async function createDianInvoiceDraft(
  input: CreateDianInvoiceDraftInput,
): Promise<DianInvoiceWithItems> {
  return requestJson<DianInvoiceWithItems>("/api/dian/invoices", {
    method: "POST",
    body: jsonBody(input),
  });
}

export async function updateDianInvoiceDraft(
  id: string,
  input: UpdateDianInvoiceDraftInput,
): Promise<DianInvoiceWithItems> {
  return requestJson<DianInvoiceWithItems>(
    `/api/dian/invoices/${encodeURIComponent(id)}`,
    { method: "PATCH", body: jsonBody(input) },
  );
}

export async function deleteDianInvoiceDraft(id: string): Promise<void> {
  await requestJson<{ ok?: boolean }>(
    `/api/dian/invoices/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export async function confirmDianInvoice(
  id: string,
  options?: { idempotencyKey?: string },
): Promise<{ invoice: DianInvoiceRow; replayed: boolean }> {
  const body: Record<string, unknown> = { confirmed: true };
  if (options?.idempotencyKey && options.idempotencyKey.trim() !== "") {
    body.idempotencyKey = options.idempotencyKey.trim();
  }
  return requestJson<{ invoice: DianInvoiceRow; replayed: boolean }>(
    `/api/dian/invoices/${encodeURIComponent(id)}/confirm`,
    { method: "POST", body: jsonBody(body) },
  );
}

export async function retryDianInvoice(id: string): Promise<{
  invoice: DianInvoiceRow;
  mode: "issue" | "reconcile";
}> {
  return requestJson<{ invoice: DianInvoiceRow; mode: "issue" | "reconcile" }>(
    `/api/dian/invoices/${encodeURIComponent(id)}/retry`,
    { method: "POST" },
  );
}

export async function cancelDianInvoice(
  id: string,
): Promise<{ invoice: DianInvoiceRow }> {
  return requestJson<{ invoice: DianInvoiceRow }>(
    `/api/dian/invoices/${encodeURIComponent(id)}/cancel`,
    { method: "POST" },
  );
}

export async function reconcileDianInvoice(
  id: string,
): Promise<{ invoice: DianInvoiceRow; job_id: string }> {
  return requestJson<{ invoice: DianInvoiceRow; job_id: string }>(
    `/api/dian/invoices/${encodeURIComponent(id)}/reconcile`,
    { method: "POST" },
  );
}

export interface CreateDianCreditNoteInput {
  reason: string;
  items?: DianDraftItemInput[];
  withholdingRates?: DianWithholdingRates;
  idempotencyKey: string;
  issueDate?: string;
  notes?: string | null;
}

export async function createDianCreditNote(
  invoiceId: string,
  input: CreateDianCreditNoteInput,
): Promise<DianInvoiceWithItems & { replayed?: boolean }> {
  return requestJson<DianInvoiceWithItems & { replayed?: boolean }>(
    `/api/dian/invoices/${encodeURIComponent(invoiceId)}/credit-note`,
    { method: "POST", body: jsonBody(input) },
  );
}

export type DianDeliveryChannel = "whatsapp" | "email";

export interface SendDianInvoiceInput {
  channel: DianDeliveryChannel;
  conversationId?: string | null;
  email?: string | null;
  requestId: string;
}

export interface SendDianInvoiceResult {
  job_id: string;
  status: string;
  channel: DianDeliveryChannel;
  replayed: boolean;
}

export async function sendDianInvoice(
  invoiceId: string,
  input: SendDianInvoiceInput,
): Promise<SendDianInvoiceResult> {
  return requestJson<SendDianInvoiceResult>(
    `/api/dian/invoices/${encodeURIComponent(invoiceId)}/send`,
    { method: "POST", body: jsonBody(input) },
  );
}

export function dianInvoiceFileUrl(
  id: string,
  kind: DianFileKind,
): string {
  return `/api/dian/invoices/${encodeURIComponent(id)}/file?kind=${kind}`;
}

export function hasPendingDianInvoices(
  invoices: readonly Pick<DianInvoiceRow, "status">[],
): boolean {
  return invoices.some(
    (invoice) => invoice.status === "queued" || invoice.status === "submitted",
  );
}

export function canRetryDianInvoice(
  invoice: Pick<DianInvoiceRow, "status" | "error_code">,
  isAdmin: boolean,
): boolean {
  if (invoice.status !== "failed") return false;
  if (invoice.error_code === "submission_uncertain") return isAdmin;
  return true;
}

export function canReconcileDianInvoice(
  invoice: Pick<DianInvoiceRow, "status" | "error_code">,
): boolean {
  return (
    invoice.status === "submitted" ||
    (invoice.status === "failed" && invoice.error_code === "submission_uncertain")
  );
}

export function generateDianIdempotencyKey(prefix = "invoice"): string {
  const randomPart =
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}:${randomPart}`.slice(0, 120);
}

/** Stable requestId for delivery dedupe (UUID when available). */
export function generateDianRequestId(): string {
  return generateDianIdempotencyKey("req").slice(4);
}

// ------------------------------------------------------------
// Draft line/totals preview helpers
// ------------------------------------------------------------

export interface DianLineForm {
  key: string;
  description: string;
  itemCode: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  taxType: DianTaxType;
  taxRatePercent: string;
}

export interface DianWithholdingFormValues {
  income: string;
  iva: string;
  ica: string;
}

let lineKeySeq = 0;

export function nextDianLineKey(): string {
  lineKeySeq += 1;
  return `line-${lineKeySeq}`;
}

export function emptyDianLineForm(key = nextDianLineKey()): DianLineForm {
  return {
    key,
    description: "",
    itemCode: "",
    quantity: "1",
    unitPrice: "0",
    discount: "0",
    taxType: "iva",
    taxRatePercent: "19",
  };
}

export function emptyDianWithholdingFormValues(): DianWithholdingFormValues {
  return { income: "0", iva: "0", ica: "0" };
}

export function bpToPercentString(bp: number): string {
  if (!Number.isFinite(bp) || bp < 0) return "0";
  const whole = Math.floor(bp / 100);
  const frac = bp % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${frac.toString().padStart(2, "0").replace(/0+$/, "")}`;
}

export function dianMicrosToQuantityString(micros: number): string {
  if (!Number.isFinite(micros) || micros <= 0) return "0";
  const whole = Math.floor(micros / 1_000_000);
  const frac = micros % 1_000_000;
  if (frac === 0) return String(whole);
  return `${whole}.${frac
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "")}`;
}

function centsToInputString(cents: number): string {
  if (!Number.isFinite(cents) || cents < 0) return "0";
  const whole = Math.floor(cents / 100);
  const frac = cents % 100;
  return `${whole}.${frac.toString().padStart(2, "0")}`;
}

export function dianLineFormFromRow(row: DianInvoiceItemRow): DianLineForm {
  return {
    key: `row-${row.id}`,
    description: row.description,
    itemCode: row.item_code ?? "",
    quantity: dianMicrosToQuantityString(row.quantity_micros),
    unitPrice: centsToInputString(row.unit_price_cents),
    discount: centsToInputString(row.discount_cents),
    taxType: row.tax_type,
    taxRatePercent: bpToPercentString(row.tax_rate_bp),
  };
}

export function dianWithholdingFormFromRates(
  rates: DianWithholdingRates | null | undefined,
): DianWithholdingFormValues {
  return {
    income: bpToPercentString(rates?.incomeBp ?? 0),
    iva: bpToPercentString(rates?.ivaBp ?? 0),
    ica: bpToPercentString(rates?.icaBp ?? 0),
  };
}

export function dianLineFormToInput(
  line: DianLineForm,
): { ok: true; item: DianDraftItemInput } | { ok: false; code: string } {
  const description = line.description.trim();
  if (description.length === 0 || description.length > 1000) {
    return { ok: false, code: "invalid_description" };
  }
  const itemCode = line.itemCode.trim();
  if (itemCode.length > 100) {
    return { ok: false, code: "invalid_item_code" };
  }
  const quantityMicros = parseQuantityToMicros(line.quantity);
  if (quantityMicros === null || quantityMicros <= 0) {
    return { ok: false, code: "invalid_quantity" };
  }
  const unitPriceCents = parseDecimalToCents(line.unitPrice);
  if (unitPriceCents === null || unitPriceCents < 0) {
    return { ok: false, code: "invalid_amount" };
  }
  const discountRaw = line.discount.trim() === "" ? "0" : line.discount;
  const discountCents = parseDecimalToCents(discountRaw);
  if (discountCents === null || discountCents < 0) {
    return { ok: false, code: "invalid_discount" };
  }
  const taxType = line.taxType;
  let taxRateBp: number;
  if (taxType === "exempt" || taxType === "excluded") {
    taxRateBp = 0;
  } else {
    const parsed = rateBpFromPercent(
      line.taxRatePercent.trim() === "" ? "0" : line.taxRatePercent,
    );
    if (parsed === null) {
      return { ok: false, code: "invalid_tax_rate" };
    }
    if (taxType === "iva" && ![0, 500, 1900].includes(parsed)) {
      return { ok: false, code: "invalid_tax_rate" };
    }
    taxRateBp = parsed;
  }
  const item: DianDraftItemInput = {
    description,
    itemCode: itemCode === "" ? null : itemCode,
    unitCode: "94",
    quantityMicros,
    unitPriceCents,
    discountCents,
    taxType,
    taxRateBp,
  };
  return { ok: true, item };
}

export function dianWithholdingFormToRates(
  values: DianWithholdingFormValues,
):
  | { ok: true; rates: Required<DianWithholdingRates> }
  | { ok: false; code: string } {
  const parse = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === "") return 0;
    return rateBpFromPercent(trimmed);
  };
  const incomeBp = parse(values.income);
  const ivaBp = parse(values.iva);
  const icaBp = parse(values.ica);
  if (incomeBp === null || ivaBp === null || icaBp === null) {
    return { ok: false, code: "invalid_withholding_rate" };
  }
  return { ok: true, rates: { incomeBp, ivaBp, icaBp } };
}

export interface DianPreviewLine {
  lineTotalCents: number;
  taxCents: number;
  taxBaseCents: number;
}

export type DianPreviewResult =
  | {
      ok: true;
      items: DianDraftItemInput[];
      totals: InvoiceTotals;
      lines: DianPreviewLine[];
      rates: Required<DianWithholdingRates>;
    }
  | { ok: false; code: string };

/**
 * Pure client-side preview mirroring the server integer arithmetic.
 * The server always recalculates authoritative totals on save/confirm.
 */
export function previewDianInvoice(
  lines: readonly DianLineForm[],
  withholdings: DianWithholdingFormValues,
): DianPreviewResult {
  if (lines.length === 0) return { ok: false, code: "items_required" };
  const ratesResult = dianWithholdingFormToRates(withholdings);
  if (!ratesResult.ok) return ratesResult;
  const items: DianDraftItemInput[] = [];
  for (const line of lines) {
    const converted = dianLineFormToInput(line);
    if (!converted.ok) return converted;
    items.push(converted.item);
  }
  try {
    const calculation = calculateInvoiceTotals(
      items.map((item) => ({
        description: item.description,
        itemCode: item.itemCode ?? null,
        unitCode: item.unitCode ?? "94",
        quantityMicros: item.quantityMicros ?? 0,
        unitPriceCents: item.unitPriceCents ?? 0,
        discountCents: item.discountCents ?? 0,
        taxType: item.taxType ?? "iva",
        taxRateBp: item.taxRateBp ?? 0,
      })),
      ratesResult.rates,
    );
    return {
      ok: true,
      items,
      totals: calculation.totals,
      rates: ratesResult.rates,
      lines: calculation.lines.map((line) => ({
        lineTotalCents: line.lineTotalCents,
        taxCents: line.taxCents,
        taxBaseCents: line.taxBaseCents,
      })),
    };
  } catch (err) {
    if (err instanceof DianError) {
      return { ok: false, code: err.code };
    }
    return { ok: false, code: "invalid_totals" };
  }
}

export { formatCOP } from "./money";
export { computeNitDv } from "./validation";

export function dianInvoiceNumberDisplay(
  invoice: Pick<DianInvoiceRow, "prefix" | "number">,
): string | null {
  return displayNumber(invoice.prefix, invoice.number);
}

export function dianShortCufe(cufe: string | null | undefined): string | null {
  if (!cufe) return null;
  const trimmed = cufe.trim();
  if (trimmed.length <= 16) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-8)}`;
}
