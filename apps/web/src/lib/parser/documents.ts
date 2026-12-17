// ============================================================
// parser/documents.ts — account-scoped document operations.
//
// Every function takes `accountId` explicitly and always filters by
// it; API routes resolve it from the session. Mutations return typed
// `{ ok: false, code }` results so routes can map stable HTTP
// statuses/localized errors without leaking internals.
// ============================================================

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  MAX_LINES,
  parserKindLimit,
  parserQuotaBucket,
  isWithinParserMonthlyCap,
} from "./limits";
import { normalizeCanonical } from "./extract-llm";
import {
  extensionForKind,
  sanitizeParserFilename,
  sha256Hex,
  sniffBytes,
} from "./sniff";
import {
  PARSER_BUCKET,
  assertAccountPath,
  buildDocumentPath,
  removeObject,
  uploadObject,
  type ParserStorageClient,
} from "./storage";
import {
  PARSER_DOC_TYPES,
  PARSER_SOURCE_CHANNELS,
  PARSER_STATUSES,
  ParserError,
  isCanonicalReceipt,
  type CanonicalDocument,
  type ParserDocType,
  type ParserDocumentLineRow,
  type ParserDocumentRow,
  type ParserInputKind,
  type ParserSourceChannel,
  type ParserStatus,
} from "./types";
import { validateCanonical } from "./validation";
import {
  isValidDateOnly,
  isPlainObject,
  type ParseResult,
} from "./api";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;

export interface ParserDocumentFilters {
  status?: ParserStatus[];
  doc_type?: ParserDocType[];
  source_channel?: ParserSourceChannel;
  from?: string;
  to?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ParserDocumentPatchInput {
  extracted?: Record<string, unknown>;
  lines?: unknown[];
  review_note?: string | null;
}

export type ParserDocumentResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string };

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const text = `${typeof record.message === "string" ? record.message : ""} ${
    typeof record.details === "string" ? record.details : ""
  }`;
  return code === "23505" || /uq_parser_documents_/i.test(text);
}

function isNoRowsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  return code === "PGRST116" || /0 rows/i.test(message);
}

export function parseListDocumentsQuery(
  params: URLSearchParams,
): ParseResult<ParserDocumentFilters> {
  const filters: ParserDocumentFilters = {};

  const parseEnumList = <T extends string>(
    name: string,
    allowed: readonly T[],
  ): { ok: true; value?: T[] } | { ok: false } => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return { ok: true };
    const parts = raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (
      parts.length === 0 ||
      parts.some((part) => !(allowed as readonly string[]).includes(part))
    ) {
      return { ok: false };
    }
    return { ok: true, value: [...new Set(parts)] as T[] };
  };

  const status = parseEnumList("status", PARSER_STATUSES);
  if (!status.ok) return { ok: false };
  if (status.value) filters.status = status.value;

  const docType = parseEnumList("doc_type", PARSER_DOC_TYPES);
  if (!docType.ok) return { ok: false };
  if (docType.value) filters.doc_type = docType.value;

  const channelRaw = params.get("source_channel");
  if (channelRaw !== null && channelRaw.trim() !== "") {
    const channel = channelRaw.trim();
    if (!(PARSER_SOURCE_CHANNELS as readonly string[]).includes(channel)) {
      return { ok: false };
    }
    filters.source_channel = channel as ParserSourceChannel;
  }

  const fromRaw = params.get("from");
  if (fromRaw !== null && fromRaw.trim() !== "") {
    if (!isValidDateOnly(fromRaw.trim())) return { ok: false };
    filters.from = fromRaw.trim();
  }
  const toRaw = params.get("to");
  if (toRaw !== null && toRaw.trim() !== "") {
    if (!isValidDateOnly(toRaw.trim())) return { ok: false };
    filters.to = toRaw.trim();
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    return { ok: false };
  }

  const qRaw = params.get("q");
  if (qRaw !== null && qRaw.trim() !== "") {
    const q = qRaw.trim();
    if (q.length > 100) return { ok: false };
    filters.q = q;
  }

  const limitRaw = params.get("limit");
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1) return { ok: false };
    filters.limit = Math.min(parsed, MAX_LIST_LIMIT);
  } else {
    filters.limit = DEFAULT_LIST_LIMIT;
  }

  const offsetRaw = params.get("offset");
  if (offsetRaw !== null && offsetRaw.trim() !== "") {
    const parsed = Number(offsetRaw);
    if (!Number.isInteger(parsed) || parsed < 0) return { ok: false };
    filters.offset = parsed;
  } else {
    filters.offset = 0;
  }

  return { ok: true, value: filters };
}

function sanitizeSearchTerm(raw: string): string {
  // Keep the `.or()` filter string from being shaped by the caller.
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

function startOfUtcMonth(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
  ).toISOString();
}

function quotaKindsFor(kind: ParserInputKind): ParserInputKind[] {
  return parserQuotaBucket(kind) === "ai" ? ["pdf", "image"] : ["xml", "zip"];
}

export async function listDocuments(
  db: SupabaseClient,
  accountId: string,
  filters: ParserDocumentFilters,
): Promise<
  ParserDocumentResult<{
    documents: ParserDocumentRow[];
    limit: number;
    offset: number;
    next_offset: number | null;
  }>
> {
  const limit = Math.max(
    1,
    Math.min(Math.floor(filters.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT),
  );
  const offset = Math.max(0, Math.floor(filters.offset ?? 0));

  let query = db
    .from("parser_documents")
    .select("*")
    .eq("account_id", accountId)
    .eq("purpose", "parser");

  if (filters.status && filters.status.length > 0) {
    query = query.in("status", filters.status);
  }
  if (filters.doc_type && filters.doc_type.length > 0) {
    query = query.in("doc_type", filters.doc_type);
  }
  if (filters.source_channel) {
    query = query.eq("source_channel", filters.source_channel);
  }
  if (filters.from) {
    query = query.gte("created_at", `${filters.from}T00:00:00.000Z`);
  }
  if (filters.to) {
    query = query.lte("created_at", `${filters.to}T23:59:59.999Z`);
  }
  if (filters.q) {
    const term = sanitizeSearchTerm(filters.q);
    if (term) {
      query = query.or(
        `original_filename.ilike.%${term}%,cufe.ilike.%${term}%`,
      );
    }
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) {
    console.error(
      "[parser documents] list failed:",
      JSON.stringify({ accountId, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  const documents = (data ?? []) as ParserDocumentRow[];
  return {
    ok: true,
    documents,
    limit,
    offset,
    next_offset: documents.length === limit ? offset + limit : null,
  };
}

export async function getDocumentRow(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<ParserDocumentResult<{ document: ParserDocumentRow }>> {
  const { data, error } = await db
    .from("parser_documents")
    .select("*")
    .eq("id", id)
    .eq("account_id", accountId)
    .eq("purpose", "parser")
    .maybeSingle();
  if (error) {
    console.error(
      "[parser documents] get failed:",
      JSON.stringify({ accountId, id, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  if (!data) return { ok: false, code: "not_found" };
  return { ok: true, document: data as ParserDocumentRow };
}

export async function getDocument(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<
  ParserDocumentResult<{
    document: ParserDocumentRow;
    lines: ParserDocumentLineRow[];
  }>
> {
  const docResult = await getDocumentRow(db, accountId, id);
  if (!docResult.ok) return docResult;

  const { data, error } = await db
    .from("parser_document_lines")
    .select("*")
    .eq("account_id", accountId)
    .eq("document_id", id)
    .order("line_number", { ascending: true });
  if (error) {
    console.error(
      "[parser documents] lines failed:",
      JSON.stringify({ accountId, id, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  return {
    ok: true,
    document: docResult.document,
    lines: (data ?? []) as ParserDocumentLineRow[],
  };
}

export async function countMonthlyUsage(
  db: SupabaseClient,
  accountId: string,
  kind: ParserInputKind,
  now: Date = new Date(),
): Promise<ParserDocumentResult<{ count: number }>> {
  const { count, error } = await db
    .from("parser_documents")
    .select("id", { count: "exact", head: true })
    .eq("account_id", accountId)
    .eq("purpose", "parser")
    .gte("created_at", startOfUtcMonth(now))
    .in("input_kind", quotaKindsFor(kind));
  if (error) {
    console.error(
      "[parser documents] quota count failed:",
      JSON.stringify({ accountId, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  return { ok: true, count: typeof count === "number" ? count : 0 };
}

export interface CreateUploadedDocumentArgs {
  accountId: string;
  userId: string;
  filename: string;
  declaredMime: string | null;
  bytes: Uint8Array;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export async function createDocumentFromUpload(
  db: SupabaseClient,
  args: CreateUploadedDocumentArgs,
): Promise<
  ParserDocumentResult<{ document: ParserDocumentRow; duplicate: boolean }>
> {
  const { accountId, userId, filename, bytes } = args;
  const env = args.env ?? process.env;
  const now = args.now ?? (() => new Date());

  if (bytes.byteLength === 0) {
    return { ok: false, code: "empty_file" };
  }

  let sniff: ReturnType<typeof sniffBytes>;
  try {
    sniff = sniffBytes(bytes);
  } catch (err) {
    if (err instanceof ParserError) {
      if (err.code === "empty") return { ok: false, code: "empty_file" };
      if (err.code === "xml_unsafe") return { ok: false, code: "xml_unsafe" };
      if (err.code === "unsupported_type") {
        return { ok: false, code: "unsupported_type" };
      }
    }
    return { ok: false, code: "unsupported_type" };
  }

  if (bytes.byteLength > parserKindLimit(sniff.kind)) {
    return { ok: false, code: "too_large" };
  }

  const sha256 = sha256Hex(bytes);

  // Dedupe by (account_id, sha256) among non-failed documents.
  const { data: existing, error: existingErr } = await db
    .from("parser_documents")
    .select("*")
    .eq("account_id", accountId)
    .eq("purpose", "parser")
    .eq("sha256", sha256)
    .neq("status", "failed")
    .limit(1)
    .maybeSingle();
  if (existingErr) {
    console.error(
      "[parser documents] dedupe lookup failed:",
      JSON.stringify({ accountId, code: "query_failed" }),
    );
    return { ok: false, code: "query_failed" };
  }
  if (existing) {
    return {
      ok: true,
      document: existing as ParserDocumentRow,
      duplicate: true,
    };
  }

  const nowDate = now();
  const usage = await countMonthlyUsage(db, accountId, sniff.kind, nowDate);
  if (!usage.ok) return { ok: false, code: usage.code };
  if (!isWithinParserMonthlyCap(usage.count, sniff.kind, env)) {
    return { ok: false, code: "parser_cap_reached" };
  }

  const docId = randomUUID();
  const ext = extensionForKind(sniff.kind, sniff.mime) || sniff.ext;
  const storagePath = buildDocumentPath(accountId, docId, ext);
  const safeFilename = sanitizeParserFilename(
    filename,
    `document.${sniff.ext}`,
  );
  const declaredMime =
    typeof args.declaredMime === "string" && args.declaredMime.trim()
      ? args.declaredMime.trim().slice(0, 120)
      : null;

  try {
    await uploadObject(
      db as unknown as ParserStorageClient,
      PARSER_BUCKET,
      storagePath,
      bytes,
      sniff.mime,
    );
  } catch (err) {
    if (err instanceof ParserError && err.code === "too_large") {
      return { ok: false, code: "too_large" };
    }
    return { ok: false, code: "storage_error" };
  }

  const row = {
    id: docId,
    account_id: accountId,
    source_channel: "web_upload" as const,
    input_kind: sniff.kind,
    status: "queued" as const,
    purpose: "parser" as const,
    uploaded_by: userId,
    storage_bucket: PARSER_BUCKET,
    storage_path: storagePath,
    original_filename: safeFilename,
    declared_mime: declaredMime,
    detected_mime: sniff.mime,
    size_bytes: bytes.byteLength,
    sha256,
    next_attempt_at: nowDate.toISOString(),
  };

  const { data, error } = await db
    .from("parser_documents")
    .insert(row)
    .select("*")
    .single();
  if (error || !data) {
    try {
      await removeObject(
        db as unknown as ParserStorageClient,
        PARSER_BUCKET,
        storagePath,
      );
    } catch {
      // best-effort rollback of the uploaded object
    }
    console.error(
      "[parser documents] insert failed:",
      JSON.stringify({ accountId, documentId: docId, code: "save_failed" }),
    );
    return { ok: false, code: "save_failed" };
  }

  return { ok: true, document: data as ParserDocumentRow, duplicate: false };
}

export function parseDocumentPatch(
  body: Record<string, unknown>,
): ParseResult<ParserDocumentPatchInput> {
  const forbidden = [
    "status",
    "account_id",
    "accountId",
    "id",
    "cufe",
    "uploaded_by",
    "reviewed_by",
    "reviewed_at",
    "storage_path",
    "storage_bucket",
  ];
  if (forbidden.some((key) => Object.prototype.hasOwnProperty.call(body, key))) {
    return { ok: false };
  }

  const patch: ParserDocumentPatchInput = {};
  let hasField = false;

  if (Object.prototype.hasOwnProperty.call(body, "extracted")) {
    if (!isPlainObject(body.extracted)) return { ok: false };
    patch.extracted = body.extracted;
    hasField = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "lines")) {
    if (
      !Array.isArray(body.lines) ||
      body.lines.length > MAX_LINES ||
      body.lines.some((line) => !isPlainObject(line))
    ) {
      return { ok: false };
    }
    patch.lines = body.lines;
    hasField = true;
  }

  const hasReviewNote = Object.prototype.hasOwnProperty.call(body, "review_note");
  const hasReviewNoteCamel = Object.prototype.hasOwnProperty.call(
    body,
    "reviewNote",
  );
  if (hasReviewNote || hasReviewNoteCamel) {
    const raw = hasReviewNote ? body.review_note : body.reviewNote;
    if (raw !== null && typeof raw !== "string") return { ok: false };
    if (typeof raw === "string" && raw.length > 1000) return { ok: false };
    patch.review_note = raw === null ? null : (raw as string);
    hasField = true;
  }

  if (!hasField) return { ok: false };
  return { ok: true, value: patch };
}

function normalizeEditedCanonical(
  raw: Record<string, unknown>,
  existing: CanonicalDocument | null,
): CanonicalDocument {
  const canonical = normalizeCanonical(raw);
  // normalizeCanonical focuses on editable fields; preserve payment
  // metadata from the payload when present, otherwise keep the prior
  // extracted values so a PATCH does not silently wipe them.
  if (Array.isArray(raw.payment_means)) {
    const means = raw.payment_means
      .filter((item): item is Record<string, unknown> => isPlainObject(item))
      .map((item) => ({
        code:
          typeof item.code === "string" ? item.code.slice(0, 32) : null,
        name:
          typeof item.name === "string" ? item.name.slice(0, 120) : null,
      }));
    canonical.payment_means = means;
  } else if (existing?.payment_means) {
    canonical.payment_means = existing.payment_means;
  }
  if (isPlainObject(raw.payment_terms)) {
    const terms = raw.payment_terms;
    canonical.payment_terms = {
      id: typeof terms.id === "string" ? terms.id.slice(0, 32) : null,
      due_date:
        typeof terms.due_date === "string"
          ? terms.due_date.slice(0, 32)
          : null,
      note: typeof terms.note === "string" ? terms.note.slice(0, 500) : null,
    };
  } else if (existing?.payment_terms) {
    canonical.payment_terms = existing.payment_terms;
  }
  return canonical;
}

function normalizeEditedLines(rawLines: unknown[]): CanonicalDocument["lines"] {
  const wrapper = normalizeCanonical({ lines: rawLines });
  return wrapper.lines;
}

async function replaceLines(
  db: SupabaseClient,
  accountId: string,
  documentId: string,
  lines: CanonicalDocument["lines"],
): Promise<{ ok: true } | { ok: false; code: string }> {
  const deleted = await db
    .from("parser_document_lines")
    .delete()
    .eq("document_id", documentId)
    .eq("account_id", accountId);
  if ((deleted as { error?: unknown } | null)?.error) {
    return { ok: false, code: "save_failed" };
  }
  if (lines.length === 0) return { ok: true };
  const rows = lines.slice(0, MAX_LINES).map((line) => ({
    account_id: accountId,
    document_id: documentId,
    line_number: line.line_number,
    description: line.description,
    item_code: line.item_code,
    unit_code: line.unit_code,
    quantity: line.quantity,
    unit_price: line.unit_price,
    discount_amount: line.discount_amount,
    charge_amount: line.charge_amount,
    tax_base: line.tax_base,
    tax_rate: line.tax_rate,
    tax_amount: line.tax_amount,
    withholding_amount: line.withholding_amount,
    line_total: line.line_total,
    tax_code: line.tax_code,
    taxes: line.taxes,
  }));
  const inserted = await db.from("parser_document_lines").insert(rows);
  if ((inserted as { error?: unknown } | null)?.error) {
    return { ok: false, code: "save_failed" };
  }
  return { ok: true };
}

export async function updateDocumentExtracted(
  db: SupabaseClient,
  args: {
    accountId: string;
    id: string;
    patch: ParserDocumentPatchInput;
    now?: () => Date;
  },
): Promise<ParserDocumentResult<{ document: ParserDocumentRow }>> {
  const { accountId, id, patch } = args;
  const now = args.now ?? (() => new Date());
  const current = await getDocumentRow(db, accountId, id);
  if (!current.ok) return current;
  const doc = current.document;

  if (doc.status !== "needs_review" && doc.status !== "parsed") {
    return { ok: false, code: "invalid_status" };
  }

  let canonical: CanonicalDocument | null =
    doc.extracted && !isCanonicalReceipt(doc.extracted)
      ? doc.extracted
      : null;
  let canonicalChanged = false;

  try {
    if (patch.extracted) {
      canonical = normalizeEditedCanonical(patch.extracted, canonical);
      canonicalChanged = true;
    }
    if (patch.lines) {
      if (!canonical) return { ok: false, code: "validation_failed" };
      const lines = normalizeEditedLines(patch.lines);
      canonical = { ...canonical, lines };
      canonicalChanged = true;
    }
  } catch {
    return { ok: false, code: "validation_failed" };
  }

  const update: Record<string, unknown> = {};
  if (canonicalChanged && canonical) {
    const validation = validateCanonical(canonical);
    update.extracted = canonical;
    update.validation = validation;
    update.doc_type = canonical.document_type;
    update.cufe = canonical.cufe ? canonical.cufe.toLowerCase() : null;
  }
  if (patch.review_note !== undefined) {
    if (patch.review_note !== null && patch.review_note.length > 1000) {
      return { ok: false, code: "validation_failed" };
    }
    update.review_note =
      patch.review_note === null
        ? null
        : patch.review_note.trim() || null;
  }
  update.updated_at = now().toISOString();

  const { data, error } = await db
    .from("parser_documents")
    .update(update)
    .eq("id", id)
    .eq("account_id", accountId)
    .select("*")
    .single();
  if (error || !data) {
    if (isUniqueViolation(error)) {
      return { ok: false, code: "duplicate_cufe" };
    }
    if (isNoRowsError(error)) return { ok: false, code: "not_found" };
    console.error(
      "[parser documents] update failed:",
      JSON.stringify({ accountId, id, code: "save_failed" }),
    );
    return { ok: false, code: "save_failed" };
  }

  if (canonicalChanged && canonical) {
    const linesResult = await replaceLines(
      db,
      accountId,
      id,
      canonical.lines,
    );
    if (!linesResult.ok) return { ok: false, code: linesResult.code };
  }

  return { ok: true, document: data as ParserDocumentRow };
}

export async function approveDocument(
  db: SupabaseClient,
  args: {
    accountId: string;
    id: string;
    userId: string;
    note?: string | null;
    now?: () => Date;
  },
): Promise<ParserDocumentResult<{ document: ParserDocumentRow }>> {
  const now = args.now ?? (() => new Date());
  const current = await getDocumentRow(db, args.accountId, args.id);
  if (!current.ok) return current;
  const doc = current.document;
  if (doc.status !== "needs_review" && doc.status !== "parsed") {
    return { ok: false, code: "invalid_status" };
  }
  if (typeof args.note === "string" && args.note.length > 1000) {
    return { ok: false, code: "validation_failed" };
  }

  const nowDate = now();
  const update: Record<string, unknown> = {
    status: "approved",
    reviewed_by: args.userId,
    reviewed_at: nowDate.toISOString(),
    updated_at: nowDate.toISOString(),
  };
  if (args.note !== undefined) {
    update.review_note =
      args.note === null ? null : args.note.trim() || null;
  }

  const { data, error } = await db
    .from("parser_documents")
    .update(update)
    .eq("id", args.id)
    .eq("account_id", args.accountId)
    .in("status", ["needs_review", "parsed"])
    .select("*")
    .single();
  if (error || !data) {
    if (isNoRowsError(error)) return { ok: false, code: "invalid_status" };
    console.error(
      "[parser documents] approve failed:",
      JSON.stringify({ accountId: args.accountId, id: args.id, code: "save_failed" }),
    );
    return { ok: false, code: "save_failed" };
  }
  return { ok: true, document: data as ParserDocumentRow };
}

export async function retryDocument(
  db: SupabaseClient,
  args: {
    accountId: string;
    id: string;
    now?: () => Date;
  },
): Promise<ParserDocumentResult<{ document: ParserDocumentRow }>> {
  const now = args.now ?? (() => new Date());
  const current = await getDocumentRow(db, args.accountId, args.id);
  if (!current.ok) return current;
  if (current.document.status !== "failed") {
    return { ok: false, code: "invalid_status" };
  }

  const nowDate = now();
  const { data, error } = await db
    .from("parser_documents")
    .update({
      status: "queued",
      attempts: 0,
      next_attempt_at: nowDate.toISOString(),
      error_code: null,
      error_message: null,
      locked_at: null,
      locked_by: null,
      lease_until: null,
      updated_at: nowDate.toISOString(),
    })
    .eq("id", args.id)
    .eq("account_id", args.accountId)
    .eq("status", "failed")
    .select("*")
    .single();
  if (error || !data) {
    if (isNoRowsError(error)) return { ok: false, code: "invalid_status" };
    console.error(
      "[parser documents] retry failed:",
      JSON.stringify({ accountId: args.accountId, id: args.id, code: "save_failed" }),
    );
    return { ok: false, code: "save_failed" };
  }
  return { ok: true, document: data as ParserDocumentRow };
}

export async function deleteDocument(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<{ ok: true } | { ok: false; code: string }> {
  const current = await getDocumentRow(db, args.accountId, args.id);
  if (!current.ok) return current;
  const doc = current.document;

  // parser-documents objects belong solely to the parser; chat-media
  // objects are shared with the inbox, so we only delete the parser row.
  if (doc.storage_bucket === PARSER_BUCKET) {
    try {
      const safePath = assertAccountPath(doc.storage_path, args.accountId);
      await removeObject(
        db as unknown as ParserStorageClient,
        PARSER_BUCKET,
        safePath,
      );
    } catch {
      // best-effort storage cleanup; the row delete still proceeds
    }
  }

  const { error } = await db
    .from("parser_documents")
    .delete()
    .eq("id", args.id)
    .eq("account_id", args.accountId)
    .eq("purpose", "parser");
  if (error) {
    console.error(
      "[parser documents] delete failed:",
      JSON.stringify({ accountId: args.accountId, id: args.id, code: "delete_failed" }),
    );
    return { ok: false, code: "delete_failed" };
  }
  return { ok: true };
}
