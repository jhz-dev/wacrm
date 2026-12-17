// ============================================================
// payments/receipt-review — account-scoped receipt listing, detail
// and human review transitions (confirm/reject) for manual payments.
//
// Every query filters by account_id explicitly (service-role client);
// cross-tenant ids resolve to not_found. Confirm runs conditional
// updates (receipt needs_review|failed -> confirmed, request pending ->
// confirmed) before best-effort post-payment effects (deal won,
// collection reminder cancel, WhatsApp confirmation with quota bypass).
// Effects never revert a confirmed payment and logs only ids/codes.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { cancelCollectionReminders } from "@/lib/collections/reminders";
import { formatCop } from "@/lib/currency";
import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

import {
  manualPaymentRequestDtoFromRow,
  type ManualPaymentRequestDto,
} from "./manual-payments";
import type { ReceiptMatch } from "./receipts";
import { isUuidString } from "./validation";

export const RECEIPT_STATUSES = [
  "processing",
  "needs_review",
  "failed",
  "confirmed",
  "rejected",
] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export interface ReceiptExtractedDto {
  amount: string | null;
  currency: string | null;
  paid_at: string | null;
  reference: string | null;
  sender_name: string | null;
  recipient_name: string | null;
  recipient_account_last4: string | null;
  bank_name: string | null;
}

export interface ReceiptRequestSummaryDto {
  id: string;
  concept: string;
  amountCents: number;
  currency: string;
  status: string;
  expiresAt: string;
  dealId: string | null;
  contactId: string | null;
  conversationId: string | null;
}

export interface ReceiptDto {
  id: string;
  accountId: string;
  paymentRequestId: string;
  parserDocumentId: string | null;
  contactId: string | null;
  conversationId: string | null;
  messageId: string | null;
  status: ReceiptStatus;
  extracted: ReceiptExtractedDto | null;
  match: ReceiptMatch | null;
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
  contactName: string | null;
  detectedMime: string | null;
  originalFilename: string | null;
  fileAvailable: boolean;
  request: ReceiptRequestSummaryDto | null;
}

interface ReceiptRow {
  id?: unknown;
  account_id?: unknown;
  payment_request_id?: unknown;
  parser_document_id?: unknown;
  contact_id?: unknown;
  conversation_id?: unknown;
  message_id?: unknown;
  status?: unknown;
  extracted?: unknown;
  match?: unknown;
  reviewed_by_user_id?: unknown;
  reviewed_at?: unknown;
  review_note?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

interface RequestRow {
  id?: unknown;
  account_id?: unknown;
  contact_id?: unknown;
  conversation_id?: unknown;
  deal_id?: unknown;
  amount_cents?: unknown;
  currency?: unknown;
  concept?: unknown;
  status?: unknown;
  expires_at?: unknown;
}

export interface ReceiptParserDocumentRow {
  id?: unknown;
  detected_mime?: unknown;
  declared_mime?: unknown;
  original_filename?: unknown;
  storage_bucket?: unknown;
  storage_path?: unknown;
}
type ParserDocRow = ReceiptParserDocumentRow;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function receiptStatusOf(value: unknown): ReceiptStatus {
  const raw = str(value);
  return (RECEIPT_STATUSES as readonly string[]).includes(raw)
    ? (raw as ReceiptStatus)
    : "processing";
}

function mapExtracted(raw: unknown): ReceiptExtractedDto | null {
  if (!isPlainObject(raw)) return null;
  return {
    amount: nullableStr(raw.amount),
    currency: nullableStr(raw.currency),
    paid_at: nullableStr(raw.paid_at),
    reference: nullableStr(raw.reference),
    sender_name: nullableStr(raw.sender_name),
    recipient_name: nullableStr(raw.recipient_name),
    recipient_account_last4: nullableStr(raw.recipient_account_last4),
    bank_name: nullableStr(raw.bank_name),
  };
}

function mapMatch(raw: unknown): ReceiptMatch | null {
  if (!isPlainObject(raw)) return null;
  const expected = raw.expected_amount_cents;
  if (typeof expected !== "number" || !Number.isFinite(expected)) return null;
  const extracted =
    typeof raw.extracted_amount_cents === "number" &&
    Number.isFinite(raw.extracted_amount_cents)
      ? raw.extracted_amount_cents
      : null;
  const delta =
    typeof raw.delta_cents === "number" && Number.isFinite(raw.delta_cents)
      ? raw.delta_cents
      : null;
  return {
    amount_matches: raw.amount_matches === true,
    expected_amount_cents: expected,
    extracted_amount_cents: extracted,
    delta_cents: delta,
  };
}

function mapRequestSummary(row: RequestRow): ReceiptRequestSummaryDto {
  return {
    id: str(row.id),
    concept: str(row.concept),
    amountCents:
      typeof row.amount_cents === "number" ? row.amount_cents : 0,
    currency: str(row.currency) || "COP",
    status: str(row.status) || "pending",
    expiresAt: str(row.expires_at),
    dealId: nullableStr(row.deal_id),
    contactId: nullableStr(row.contact_id),
    conversationId: nullableStr(row.conversation_id),
  };
}

function baseReceiptDto(
  row: ReceiptRow,
  extras: {
    request?: RequestRow | null;
    contactName?: string | null;
    doc?: ParserDocRow | null;
    accountId: string;
  },
): ReceiptDto {
  const request = extras.request ?? null;
  const doc = extras.doc ?? null;
  const bucket = doc ? str(doc.storage_bucket) : "";
  const path = doc ? str(doc.storage_path) : "";
  const storageAllowed =
    bucket === "parser-documents" || bucket === "chat-media";
  const fileAvailable =
    Boolean(doc) &&
    storageAllowed &&
    path.length > 0 &&
    path.startsWith(`account-${extras.accountId}/`);
  return {
    id: str(row.id),
    accountId: str(row.account_id) || extras.accountId,
    paymentRequestId: str(row.payment_request_id),
    parserDocumentId: nullableStr(row.parser_document_id),
    contactId:
      nullableStr(row.contact_id) ?? (request ? nullableStr(request.contact_id) : null),
    conversationId:
      nullableStr(row.conversation_id) ??
      (request ? nullableStr(request.conversation_id) : null),
    messageId: nullableStr(row.message_id),
    status: receiptStatusOf(row.status),
    extracted: mapExtracted(row.extracted),
    match: mapMatch(row.match),
    reviewedByUserId: nullableStr(row.reviewed_by_user_id),
    reviewedAt: nullableStr(row.reviewed_at),
    reviewNote: nullableStr(row.review_note),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    contactName: extras.contactName ?? null,
    detectedMime: doc
      ? nullableStr(doc.detected_mime) ?? nullableStr(doc.declared_mime)
      : null,
    originalFilename: doc ? nullableStr(doc.original_filename) : null,
    fileAvailable,
    request: request ? mapRequestSummary(request) : null,
  };
}

async function hydrateReceipts(
  db: SupabaseClient,
  accountId: string,
  rows: ReceiptRow[],
): Promise<
  | { ok: true; receipts: ReceiptDto[] }
  | { ok: false; code: "load_failed" }
> {
  if (rows.length === 0) return { ok: true, receipts: [] };

  const requestIds = [
    ...new Set(rows.map((row) => str(row.payment_request_id)).filter(Boolean)),
  ];
  const contactIds = [
    ...new Set(
      rows
        .map((row) => nullableStr(row.contact_id))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const docIds = [
    ...new Set(
      rows
        .map((row) => nullableStr(row.parser_document_id))
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const requestById = new Map<string, RequestRow>();
  if (requestIds.length > 0) {
    const { data, error } = await db
      .from("manual_payment_requests")
      .select(
        "id, concept, amount_cents, currency, status, expires_at, deal_id, contact_id, conversation_id",
      )
      .eq("account_id", accountId)
      .in("id", requestIds);
    if (error) return { ok: false, code: "load_failed" };
    for (const row of (Array.isArray(data) ? data : []) as RequestRow[]) {
      if (typeof row.id === "string") requestById.set(row.id, row);
    }
  }

  const contactNameById = new Map<string, string | null>();
  const allContactIds = new Set(contactIds);
  for (const request of requestById.values()) {
    const id = nullableStr(request.contact_id);
    if (id) allContactIds.add(id);
  }
  if (allContactIds.size > 0) {
    const { data, error } = await db
      .from("contacts")
      .select("id, name")
      .eq("account_id", accountId)
      .in("id", [...allContactIds]);
    if (error) return { ok: false, code: "load_failed" };
    for (const row of (Array.isArray(data) ? data : []) as {
      id?: unknown;
      name?: unknown;
    }[]) {
      if (typeof row.id === "string") {
        contactNameById.set(row.id, nullableStr(row.name));
      }
    }
  }

  const docById = new Map<string, ParserDocRow>();
  if (docIds.length > 0) {
    const { data, error } = await db
      .from("parser_documents")
      .select(
        "id, detected_mime, declared_mime, original_filename, storage_bucket, storage_path",
      )
      .eq("account_id", accountId)
      .eq("purpose", "payment_receipt")
      .in("id", docIds);
    if (error) return { ok: false, code: "load_failed" };
    for (const row of (Array.isArray(data) ? data : []) as ParserDocRow[]) {
      if (typeof row.id === "string") docById.set(row.id, row);
    }
  }

  const receipts = rows.map((row) => {
    const request = requestById.get(str(row.payment_request_id)) ?? null;
    const contactId =
      nullableStr(row.contact_id) ??
      (request ? nullableStr(request.contact_id) : null);
    const docId = nullableStr(row.parser_document_id);
    return baseReceiptDto(row, {
      accountId,
      request,
      contactName: contactId ? (contactNameById.get(contactId) ?? null) : null,
      doc: docId ? (docById.get(docId) ?? null) : null,
    });
  });
  return { ok: true, receipts };
}

export interface ReceiptListFilters {
  status?: ReceiptStatus[];
  paymentRequestId?: string | null;
  contactId?: string | null;
  limit?: number;
}

export type ReceiptListParseResult =
  | { ok: true; value: ReceiptListFilters }
  | { ok: false; code: "invalid_status" | "invalid_body" };

export function parseReceiptListQuery(
  params: URLSearchParams,
): ReceiptListParseResult {
  const filters: ReceiptListFilters = {};

  const rawStatuses = params
    .getAll("status")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (rawStatuses.length > 0) {
    if (
      rawStatuses.some(
        (status) => !(RECEIPT_STATUSES as readonly string[]).includes(status),
      )
    ) {
      return { ok: false, code: "invalid_status" };
    }
    filters.status = [...new Set(rawStatuses)] as ReceiptStatus[];
  }

  const paymentRequestId = params.get("payment_request_id")?.trim() || null;
  if (paymentRequestId && !isUuidString(paymentRequestId)) {
    return { ok: false, code: "invalid_body" };
  }
  if (paymentRequestId) filters.paymentRequestId = paymentRequestId;

  const contactId = params.get("contact_id")?.trim() || null;
  if (contactId && !isUuidString(contactId)) {
    return { ok: false, code: "invalid_body" };
  }
  if (contactId) filters.contactId = contactId;

  const rawLimit = params.get("limit");
  if (rawLimit !== null && rawLimit.trim() !== "") {
    if (!/^\d+$/.test(rawLimit.trim())) {
      return { ok: false, code: "invalid_body" };
    }
    const parsed = Number(rawLimit.trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, code: "invalid_body" };
    }
    filters.limit = Math.min(parsed, 100);
  } else {
    filters.limit = 50;
  }

  return { ok: true, value: filters };
}

export type ReceiptListResult =
  | { ok: true; receipts: ReceiptDto[] }
  | { ok: false; code: "load_failed" };

export async function listReceipts(
  db: SupabaseClient,
  accountId: string,
  filters: ReceiptListFilters = {},
): Promise<ReceiptListResult> {
  const limit = Math.max(1, Math.min(Math.floor(filters.limit ?? 50), 100));
  let query = db
    .from("manual_payment_receipts")
    .select("*")
    .eq("account_id", accountId);
  if (filters.status && filters.status.length > 0) {
    query = query.in("status", filters.status);
  }
  if (filters.paymentRequestId) {
    query = query.eq("payment_request_id", filters.paymentRequestId);
  }
  if (filters.contactId) {
    query = query.eq("contact_id", filters.contactId);
  }
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return { ok: false, code: "load_failed" };
  const rows = (Array.isArray(data) ? data : []) as ReceiptRow[];
  return hydrateReceipts(db, accountId, rows);
}

export type ReceiptGetResult =
  | { ok: true; receipt: ReceiptDto | null }
  | { ok: false; code: "load_failed" };

async function loadReceiptRow(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<
  | { ok: true; row: ReceiptRow | null }
  | { ok: false; code: "load_failed" }
> {
  const { data, error } = await db
    .from("manual_payment_receipts")
    .select("*")
    .eq("id", id)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) return { ok: false, code: "load_failed" };
  return { ok: true, row: (data as ReceiptRow | null) ?? null };
}

export async function getReceipt(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<ReceiptGetResult> {
  const loaded = await loadReceiptRow(db, accountId, id);
  if (!loaded.ok) return loaded;
  if (!loaded.row) return { ok: true, receipt: null };
  const hydrated = await hydrateReceipts(db, accountId, [loaded.row]);
  if (!hydrated.ok) return hydrated;
  return { ok: true, receipt: hydrated.receipts[0] ?? null };
}

export async function getReceiptParserDocument(
  db: SupabaseClient,
  accountId: string,
  parserDocumentId: string,
): Promise<
  | { ok: true; document: ReceiptParserDocumentRow | null }
  | { ok: false; code: "load_failed" }
> {
  const { data, error } = await db
    .from("parser_documents")
    .select(
      "id, detected_mime, declared_mime, original_filename, storage_bucket, storage_path",
    )
    .eq("id", parserDocumentId)
    .eq("account_id", accountId)
    .eq("purpose", "payment_receipt")
    .maybeSingle();
  if (error) return { ok: false, code: "load_failed" };
  return { ok: true, document: (data as ReceiptParserDocumentRow | null) ?? null };
}

export interface ReceiptDocumentMeta {
  detectedMime: string | null;
  declaredMime: string | null;
  originalFilename: string | null;
  storageBucket: string;
  storagePath: string;
}

export function receiptDocumentMeta(
  doc: ReceiptParserDocumentRow | null,
): ReceiptDocumentMeta | null {
  if (!doc) return null;
  return {
    detectedMime: nullableStr(doc.detected_mime),
    declaredMime: nullableStr(doc.declared_mime),
    originalFilename: nullableStr(doc.original_filename),
    storageBucket: str(doc.storage_bucket),
    storagePath: str(doc.storage_path),
  };
}

const RECEIPT_DEFAULT_NOTE_MAX = 1000;

export function validateReviewNote(
  value: unknown,
): { ok: true; note: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, note: null };
  if (typeof value !== "string") return { ok: false };
  if (value.length > RECEIPT_DEFAULT_NOTE_MAX) return { ok: false };
  return { ok: true, note: value.trim() || null };
}

export function buildReceiptConfirmationEs(args: {
  amountCents: number;
  concept: string;
}): string {
  const amount = formatCop(args.amountCents / 100);
  return `¡Confirmamos tu pago! Recibimos ${amount} por "${args.concept}". ¡Gracias por tu compra.`;
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  if (err instanceof Error && err.name) return err.name;
  return "error";
}

function logSafe(
  level: "warn" | "error",
  message: string,
  payload: Record<string, string | undefined>,
): void {
  const text = JSON.stringify(payload);
  if (level === "warn") console.warn(message, text);
  else console.error(message, text);
}

async function runConfirmationEffects(
  db: SupabaseClient,
  args: {
    accountId: string;
    receiptId: string;
    request: RequestRow;
  },
): Promise<{ confirmationSent: boolean }> {
  const { accountId, receiptId, request } = args;
  const requestId = str(request.id);
  const dealId = nullableStr(request.deal_id);

  if (dealId) {
    try {
      const { error } = await db
        .from("deals")
        .update({ status: "won" })
        .eq("id", dealId)
        .eq("account_id", accountId);
      if (error) {
        logSafe("error", "[payments receipts] deal won update failed:", {
          accountId,
          receiptId,
          requestId,
          dealId,
          code: errorCodeOf(error),
        });
      }
    } catch (err) {
      logSafe("error", "[payments receipts] deal won update threw:", {
        accountId,
        receiptId,
        requestId,
        dealId,
        code: errorCodeOf(err),
      });
    }
    try {
      await cancelCollectionReminders({
        db,
        accountId,
        dealId,
        reason: "deal_won",
      });
    } catch (err) {
      logSafe("error", "[payments receipts] cancel reminders threw:", {
        accountId,
        receiptId,
        requestId,
        dealId,
        code: errorCodeOf(err),
      });
    }
  }

  let confirmationSent = false;
  const contactId = nullableStr(request.contact_id);
  try {
    let conversationId: string | null = null;
    const requestConversationId = nullableStr(request.conversation_id);
    if (requestConversationId) {
      const { data: conv, error } = await db
        .from("conversations")
        .select("id")
        .eq("id", requestConversationId)
        .eq("account_id", accountId)
        .maybeSingle();
      if (error) {
        logSafe("error", "[payments receipts] conversation lookup failed:", {
          accountId,
          receiptId,
          requestId,
          conversationId: requestConversationId,
          code: "lookup_failed",
        });
      } else if (conv && typeof (conv as { id?: unknown }).id === "string") {
        conversationId = (conv as { id: string }).id;
      }
    }
    if (!conversationId && contactId) {
      const { data: conv, error } = await db
        .from("conversations")
        .select("id")
        .eq("contact_id", contactId)
        .eq("account_id", accountId)
        .maybeSingle();
      if (error) {
        logSafe("error", "[payments receipts] contact conversation lookup failed:", {
          accountId,
          receiptId,
          requestId,
          code: "lookup_failed",
        });
      } else if (conv && typeof (conv as { id?: unknown }).id === "string") {
        conversationId = (conv as { id: string }).id;
      }
    }
    if (!conversationId) return { confirmationSent: false };

    const amountCents =
      typeof request.amount_cents === "number" ? request.amount_cents : 0;
    const contentText = buildReceiptConfirmationEs({
      amountCents,
      concept: str(request.concept),
    });
    await sendMessageToConversation(db, accountId, {
      conversationId,
      messageType: "text",
      contentText,
      senderId: null,
      bypassConversationQuota: true,
    });
    confirmationSent = true;
  } catch (err) {
    logSafe("error", "[payments receipts] confirmation send failed:", {
      accountId,
      receiptId,
      requestId,
      code: errorCodeOf(err),
    });
  }
  return { confirmationSent };
}

export type ConfirmReceiptFailureCode =
  | "not_found"
  | "invalid_note"
  | "invalid_status"
  | "already_confirmed"
  | "already_processed"
  | "request_expired"
  | "request_not_found"
  | "load_failed"
  | "save_failed";

export type ConfirmReceiptResult =
  | {
      ok: true;
      receipt: ReceiptDto;
      request: ManualPaymentRequestDto;
      confirmationSent: boolean;
    }
  | { ok: false; code: ConfirmReceiptFailureCode };

export interface ConfirmReceiptArgs {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  id: string;
  note?: unknown;
  now?: Date;
}

export async function confirmReceipt(
  args: ConfirmReceiptArgs,
): Promise<ConfirmReceiptResult> {
  const { db, accountId, userId, id } = args;
  const nowDate = args.now ?? new Date();
  const nowIso = nowDate.toISOString();

  const parsedNote = validateReviewNote(args.note);
  if (!parsedNote.ok) return { ok: false, code: "invalid_note" };

  const loaded = await loadReceiptRow(db, accountId, id);
  if (!loaded.ok) return { ok: false, code: "load_failed" };
  const receiptRow = loaded.row;
  if (!receiptRow) return { ok: false, code: "not_found" };

  const receiptStatus = receiptStatusOf(receiptRow.status);
  if (receiptStatus === "confirmed") {
    return { ok: false, code: "already_confirmed" };
  }
  if (receiptStatus === "rejected") {
    return { ok: false, code: "already_processed" };
  }
  if (receiptStatus !== "needs_review" && receiptStatus !== "failed") {
    return { ok: false, code: "invalid_status" };
  }

  const paymentRequestId = str(receiptRow.payment_request_id);
  const { data: requestData, error: requestError } = await db
    .from("manual_payment_requests")
    .select("*")
    .eq("id", paymentRequestId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (requestError) return { ok: false, code: "load_failed" };
  if (!requestData) return { ok: false, code: "request_not_found" };
  const requestRow = requestData as RequestRow;
  const requestStatus = str(requestRow.status) || "pending";

  if (requestStatus === "confirmed") {
    return { ok: false, code: "already_confirmed" };
  }
  if (requestStatus !== "pending") {
    return { ok: false, code: "already_processed" };
  }
  const expiresAtMs = Date.parse(str(requestRow.expires_at));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowDate.getTime()) {
    return { ok: false, code: "request_expired" };
  }

  const { data: updatedReceiptData, error: receiptError } = await db
    .from("manual_payment_receipts")
    .update({
      status: "confirmed",
      reviewed_by_user_id: userId,
      reviewed_at: nowIso,
      review_note: parsedNote.note,
      updated_at: nowIso,
    })
    .eq("id", id)
    .eq("account_id", accountId)
    .in("status", ["needs_review", "failed"])
    .select("*")
    .maybeSingle();
  if (receiptError) return { ok: false, code: "save_failed" };
  if (!updatedReceiptData) return { ok: false, code: "already_processed" };

  const { data: updatedRequestData, error: requestUpdateError } = await db
    .from("manual_payment_requests")
    .update({
      status: "confirmed",
      confirmed_at: nowIso,
      confirmed_by_user_id: userId,
      updated_at: nowIso,
    })
    .eq("id", paymentRequestId)
    .eq("account_id", accountId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (requestUpdateError || !updatedRequestData) {
    // Roll back the receipt transition best-effort so a failed request
    // update does not leave an inconsistent confirmed receipt.
    try {
      await db
        .from("manual_payment_receipts")
        .update({
          status: receiptStatus,
          reviewed_by_user_id: null,
          reviewed_at: null,
          review_note:
            typeof receiptRow.review_note === "string"
              ? receiptRow.review_note
              : null,
          updated_at: nowIso,
        })
        .eq("id", id)
        .eq("account_id", accountId);
    } catch {
      logSafe("error", "[payments receipts] receipt rollback failed:", {
        accountId,
        receiptId: id,
        requestId: paymentRequestId,
        code: "rollback_failed",
      });
    }
    if (requestUpdateError) return { ok: false, code: "save_failed" };
    const { data: latestRequest } = await db
      .from("manual_payment_requests")
      .select("status")
      .eq("id", paymentRequestId)
      .eq("account_id", accountId)
      .maybeSingle();
    if (
      latestRequest &&
      str((latestRequest as { status?: unknown }).status) === "confirmed"
    ) {
      return { ok: false, code: "already_confirmed" };
    }
    return { ok: false, code: "already_processed" };
  }

  const updatedRequestRow = updatedRequestData as RequestRow;
  const { confirmationSent } = await runConfirmationEffects(db, {
    accountId,
    receiptId: id,
    request: updatedRequestRow,
  });

  const hydrated = await hydrateReceipts(db, accountId, [
    updatedReceiptData as ReceiptRow,
  ]);
  const receipt = hydrated.ok
    ? hydrated.receipts[0]
    : baseReceiptDto(updatedReceiptData as ReceiptRow, {
        accountId,
        request: updatedRequestRow,
      });
  if (!receipt) return { ok: false, code: "save_failed" };

  return {
    ok: true,
    receipt,
    request: manualPaymentRequestDtoFromRow(updatedRequestRow),
    confirmationSent,
  };
}

export type RejectReceiptFailureCode =
  | "not_found"
  | "invalid_note"
  | "invalid_status"
  | "already_processed"
  | "load_failed"
  | "save_failed";

export type RejectReceiptResult =
  | { ok: true; receipt: ReceiptDto }
  | { ok: false; code: RejectReceiptFailureCode };

export async function rejectReceipt(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  id: string;
  reason?: unknown;
  now?: Date;
}): Promise<RejectReceiptResult> {
  const { db, accountId, userId, id } = args;
  const nowDate = args.now ?? new Date();
  const nowIso = nowDate.toISOString();

  const parsedNote = validateReviewNote(args.reason);
  if (!parsedNote.ok) return { ok: false, code: "invalid_note" };

  const loaded = await loadReceiptRow(db, accountId, id);
  if (!loaded.ok) return { ok: false, code: "load_failed" };
  const receiptRow = loaded.row;
  if (!receiptRow) return { ok: false, code: "not_found" };

  const status = receiptStatusOf(receiptRow.status);
  if (status === "confirmed" || status === "rejected") {
    return { ok: false, code: "already_processed" };
  }
  if (status !== "needs_review" && status !== "failed") {
    return { ok: false, code: "invalid_status" };
  }

  const { data: updatedRow, error } = await db
    .from("manual_payment_receipts")
    .update({
      status: "rejected",
      reviewed_by_user_id: userId,
      reviewed_at: nowIso,
      review_note: parsedNote.note,
      updated_at: nowIso,
    })
    .eq("id", id)
    .eq("account_id", accountId)
    .in("status", ["needs_review", "failed"])
    .select("*")
    .maybeSingle();
  if (error) return { ok: false, code: "save_failed" };
  if (!updatedRow) return { ok: false, code: "already_processed" };

  const hydrated = await hydrateReceipts(db, accountId, [
    updatedRow as ReceiptRow,
  ]);
  if (!hydrated.ok) return { ok: false, code: "load_failed" };
  const receipt = hydrated.receipts[0];
  if (!receipt) return { ok: false, code: "load_failed" };
  return { ok: true, receipt };
}
