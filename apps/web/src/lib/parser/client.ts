// ============================================================
// parser/client.ts — browser-safe fetch helpers for the parser
// dashboard APIs (/api/parser/*).
//
// Client components never import server-only parser modules (gate,
// documents, export, sniff, storage…). They only use the serialisable
// types and the helpers below. Errors are normalized to
// ParserApiError carrying HTTP status, stable code and the server's
// localized message.
// ============================================================

import {
  IMAGE_MAX_BYTES,
  PDF_MAX_BYTES,
  STORAGE_MAX_BYTES,
  XML_MAX_BYTES,
  ZIP_MAX_BYTES,
  parserKindLimit,
} from "./limits";
import { isCanonicalReceipt } from "./types";
import type {
  CanonicalDocument,
  CanonicalLine,
  CanonicalTax,
  ParserDocType,
  ParserDocumentLineRow,
  ParserDocumentRow,
  ParserExportRow,
  ParserInputKind,
  ParserSourceChannel,
  ParserStatus,
  ValidationIssue,
  ValidationReport,
} from "./types";

export type {
  CanonicalDocument,
  CanonicalLine,
  CanonicalTax,
  ParserDocType,
  ParserDocumentLineRow,
  ParserDocumentRow,
  ParserExportRow,
  ParserInputKind,
  ParserSourceChannel,
  ParserStatus,
  ValidationIssue,
  ValidationReport,
};

// Client-safe mirror of the DB enums (type-only imports above are
// erased; keeping the runtime arrays here avoids pulling the
// server-annotated domain types module into the browser graph).
export const PARSER_STATUS_VALUES: readonly ParserStatus[] = [
  "queued",
  "processing",
  "parsed",
  "needs_review",
  "approved",
  "exported",
  "failed",
];

export const PARSER_DOC_TYPE_VALUES: readonly ParserDocType[] = [
  "invoice",
  "credit_note",
  "debit_note",
  "attached_document",
  "other",
];

export const PARSER_INPUT_KIND_VALUES: readonly ParserInputKind[] = [
  "xml",
  "zip",
  "pdf",
  "image",
];

export const PARSER_SOURCE_CHANNEL_VALUES: readonly ParserSourceChannel[] = [
  "web_upload",
  "whatsapp_media",
];

export const PARSER_POLL_INTERVAL_MS = 3000;

export const PARSER_MAX_UPLOAD_BYTES = STORAGE_MAX_BYTES;

export const PARSER_ACCEPT_ATTRIBUTE =
  ".xml,.zip,.pdf,.jpg,.jpeg,.png,.webp,application/xml,text/xml,application/zip,application/x-zip-compressed,application/pdf,image/jpeg,image/png,image/webp";

export class ParserApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = "ParserApiError";
    this.status = status;
    this.code = code;
  }
}

/** Localized message from a failed request, falling back to UI copy. */
export function parserErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ParserApiError && err.message.trim() !== "") {
    return err.message;
  }
  return fallback;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const isFormData =
    typeof FormData !== "undefined" && init?.body instanceof FormData;
  if (
    init?.body !== undefined &&
    !isFormData &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers, cache: "no-store" });
  } catch {
    throw new ParserApiError(0, null, "");
  }

  let data: unknown = null;
  try {
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const body = data as { error?: unknown; code?: unknown } | null;
    const message =
      body && typeof body.error === "string" ? body.error : "";
    const code = body && typeof body.code === "string" ? body.code : null;
    throw new ParserApiError(res.status, code, message);
  }

  return data as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

// ------------------------------------------------------------
// Documents
// ------------------------------------------------------------

export interface ParserDocumentsQuery {
  status?: readonly ParserStatus[];
  doc_type?: readonly ParserDocType[];
  source_channel?: ParserSourceChannel;
  from?: string;
  to?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ParserDocumentsPage {
  documents: ParserDocumentRow[];
  limit: number;
  offset: number;
  next_offset: number | null;
}

export function buildParserDocumentsQuery(
  query: ParserDocumentsQuery = {},
): string {
  const params = new URLSearchParams();
  if (query.status && query.status.length > 0) {
    params.set("status", query.status.join(","));
  }
  if (query.doc_type && query.doc_type.length > 0) {
    params.set("doc_type", query.doc_type.join(","));
  }
  if (query.source_channel) {
    params.set("source_channel", query.source_channel);
  }
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.q && query.q.trim()) params.set("q", query.q.trim());
  if (query.limit) params.set("limit", String(query.limit));
  if (query.offset) params.set("offset", String(query.offset));
  return params.toString();
}

export async function listParserDocuments(
  query: ParserDocumentsQuery = {},
): Promise<ParserDocumentsPage> {
  const qs = buildParserDocumentsQuery(query);
  const data = await requestJson<Partial<ParserDocumentsPage>>(
    `/api/parser/documents${qs ? `?${qs}` : ""}`,
  );
  return {
    documents: Array.isArray(data?.documents) ? data.documents : [],
    limit: typeof data?.limit === "number" ? data.limit : (query.limit ?? 50),
    offset: typeof data?.offset === "number" ? data.offset : (query.offset ?? 0),
    next_offset:
      typeof data?.next_offset === "number" ? data.next_offset : null,
  };
}

export interface ParserUploadResult {
  document: ParserDocumentRow;
  duplicate: boolean;
}

export async function uploadParserDocument(
  file: File,
): Promise<ParserUploadResult> {
  const form = new FormData();
  form.append("file", file);
  const data = await requestJson<{
    document: ParserDocumentRow;
    duplicate?: boolean;
  }>("/api/parser/documents", { method: "POST", body: form });
  return { document: data.document, duplicate: data.duplicate === true };
}

export interface ParserDocumentDetail {
  document: ParserDocumentRow;
  lines: ParserDocumentLineRow[];
  file_url: string;
}

export function parserDocumentFileUrl(id: string): string {
  return `/api/parser/documents/${encodeURIComponent(id)}/file`;
}

export function parserExportDownloadUrl(exportId: string): string {
  return `/api/parser/exports/${encodeURIComponent(exportId)}/download`;
}

export async function getParserDocument(
  id: string,
): Promise<ParserDocumentDetail> {
  const data = await requestJson<Partial<ParserDocumentDetail>>(
    `/api/parser/documents/${encodeURIComponent(id)}`,
  );
  if (!data?.document) {
    throw new ParserApiError(404, "not_found", "");
  }
  return {
    document: data.document,
    lines: Array.isArray(data.lines) ? data.lines : [],
    file_url:
      typeof data.file_url === "string" && data.file_url.trim() !== ""
        ? data.file_url
        : parserDocumentFileUrl(id),
  };
}

export interface ParserDocumentPatch {
  extracted?: Record<string, unknown>;
  lines?: unknown[];
  review_note?: string | null;
}

export async function updateParserDocument(
  id: string,
  patch: ParserDocumentPatch,
): Promise<ParserDocumentRow> {
  const data = await requestJson<{ document: ParserDocumentRow }>(
    `/api/parser/documents/${encodeURIComponent(id)}`,
    { method: "PATCH", body: jsonBody(patch) },
  );
  return data.document;
}

export async function approveParserDocument(
  id: string,
  reviewNote?: string | null,
): Promise<ParserDocumentRow> {
  const body =
    reviewNote === undefined ? {} : { review_note: reviewNote };
  const data = await requestJson<{ document: ParserDocumentRow }>(
    `/api/parser/documents/${encodeURIComponent(id)}/approve`,
    { method: "POST", body: jsonBody(body) },
  );
  return data.document;
}

export async function retryParserDocument(
  id: string,
): Promise<ParserDocumentRow> {
  const data = await requestJson<{ document: ParserDocumentRow }>(
    `/api/parser/documents/${encodeURIComponent(id)}/retry`,
    { method: "POST" },
  );
  return data.document;
}

export async function deleteParserDocument(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/parser/documents/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ------------------------------------------------------------
// Export
// ------------------------------------------------------------

export type ParserExportFormat = "xlsx" | "csv";

export interface ParserExportRequestFilters {
  from?: string;
  to?: string;
  status?: ParserStatus[];
  doc_type?: ParserDocType[];
}

export interface ParserExportRequest {
  format: ParserExportFormat;
  filters?: ParserExportRequestFilters;
}

export interface ParserExportDto {
  id: string;
  format: ParserExportFormat;
  file_name: string;
  row_count: number;
  document_count: number;
  created_at: string;
  download_url: string;
}

export async function createParserExport(
  input: ParserExportRequest,
): Promise<ParserExportDto> {
  const filters: ParserExportRequestFilters = {};
  if (input.filters?.from) filters.from = input.filters.from;
  if (input.filters?.to) filters.to = input.filters.to;
  if (input.filters?.status && input.filters.status.length > 0) {
    filters.status = input.filters.status;
  }
  if (input.filters?.doc_type && input.filters.doc_type.length > 0) {
    filters.doc_type = input.filters.doc_type;
  }
  const body: ParserExportRequest = {
    format: input.format,
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
  };
  const data = await requestJson<{ export: ParserExportDto }>(
    "/api/parser/export",
    { method: "POST", body: jsonBody(body) },
  );
  const exp = data.export;
  return {
    ...exp,
    download_url:
      typeof exp.download_url === "string" && exp.download_url.trim() !== ""
        ? exp.download_url
        : parserExportDownloadUrl(exp.id),
  };
}

// ------------------------------------------------------------
// Client-side upload validation / polling helpers
// ------------------------------------------------------------

export type ParserUploadValidationCode = "empty" | "invalidType" | "tooLarge";

const EXTENSION_KINDS: Record<string, ParserInputKind> = {
  xml: "xml",
  zip: "zip",
  pdf: "pdf",
  jpg: "image",
  jpeg: "image",
  png: "image",
  webp: "image",
};

const MIME_KINDS: Record<string, ParserInputKind> = {
  "application/xml": "xml",
  "text/xml": "xml",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/pdf": "pdf",
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
};

export function parserUploadKind(file: {
  name: string;
  type: string;
}): ParserInputKind | null {
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot >= 0) {
    const ext = name.slice(dot + 1);
    if (EXTENSION_KINDS[ext]) return EXTENSION_KINDS[ext];
  }
  const mime = (file.type || "").toLowerCase().split(";")[0].trim();
  if (MIME_KINDS[mime]) return MIME_KINDS[mime];
  return null;
}

export function validateParserUploadFile(file: {
  name: string;
  type: string;
  size: number;
}): { ok: true; kind: ParserInputKind } | {
  ok: false;
  code: ParserUploadValidationCode;
} {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, code: "empty" };
  }
  const kind = parserUploadKind(file);
  if (!kind) return { ok: false, code: "invalidType" };
  const limit = Math.min(parserKindLimit(kind), STORAGE_MAX_BYTES);
  if (file.size > limit) return { ok: false, code: "tooLarge" };
  return { ok: true, kind };
}

export type ParserUploadErrorCode =
  | "invalidType"
  | "tooLarge"
  | "empty"
  | "capReached"
  | "generic";

export function parserUploadErrorCode(err: unknown): ParserUploadErrorCode {
  if (!(err instanceof ParserApiError)) return "generic";
  switch (err.code) {
    case "parser_cap_reached":
      return "capReached";
    case "too_large":
      return "tooLarge";
    case "empty_file":
      return "empty";
    case "unsupported_type":
      return "invalidType";
    default:
      if (err.status === 413) return "tooLarge";
      if (err.status === 415) return "invalidType";
      return "generic";
  }
}

export function hasPendingParserDocuments(
  documents: readonly { status: ParserStatus }[],
): boolean {
  return documents.some(
    (doc) => doc.status === "queued" || doc.status === "processing",
  );
}

function invoiceExtracted(doc: ParserDocumentRow): CanonicalDocument | null {
  const value = doc.extracted;
  return value && !isCanonicalReceipt(value) ? value : null;
}

export function parserDocumentNumber(doc: ParserDocumentRow): string {
  const extracted = invoiceExtracted(doc);
  const prefix = extracted?.prefix?.trim() ?? "";
  const number = extracted?.number?.trim() ?? "";
  if (prefix && number) {
    return number.toLowerCase().startsWith(prefix.toLowerCase())
      ? number
      : `${prefix}-${number}`;
  }
  return number || "—";
}

export function parserDocumentSupplier(doc: ParserDocumentRow): string {
  const supplier = invoiceExtracted(doc)?.supplier;
  const name = supplier?.name?.trim();
  if (name) return name;
  const id = supplier?.id_number?.trim();
  if (id) return id;
  return "—";
}

export function parserDocumentTotal(doc: ParserDocumentRow): string {
  const extracted = invoiceExtracted(doc);
  const payable = extracted?.totals?.payable_amount?.trim();
  if (!payable) return "—";
  const currency = extracted?.currency?.trim();
  return currency ? `${payable} ${currency}` : payable;
}

export const PARSER_UPLOAD_LIMIT_HINTS = {
  xml: XML_MAX_BYTES,
  zip: ZIP_MAX_BYTES,
  pdf: PDF_MAX_BYTES,
  image: IMAGE_MAX_BYTES,
} as const;
