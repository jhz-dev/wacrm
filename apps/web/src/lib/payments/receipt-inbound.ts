// ============================================================
// payments/receipt-inbound — best-effort WhatsApp media hook for
// manual payment receipts (Slice 2).
//
// Called from the WhatsApp webhook after the message was persisted
// for the first time, before the normal parser hook. It only enqueues
// a parser_documents row (purpose='payment_receipt') and a linked
// manual_payment_receipts row (status='processing') when:
//   - payments.receipt_review entitlement AND the
//     payments_receipt_review_enabled flag are both on,
//   - the media URL is a durable chat-media object owned by the
//     account (never a Meta proxy URL),
//   - MIME/filename is PDF/JPEG/PNG/WEBP (XML/ZIP are rejected),
//   - there is a pending, non-expired manual_payment_request for the
//     contact (preferring the same conversation, newest first),
//   - the internal message id was not already captured.
//
// It never downloads media, never calls AI, never enforces the parser
// module cap/kill-switch and never throws: any failure becomes a
// safe no-op so the webhook/reply path is untouched.
// ============================================================

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { FeatureFlagChecker } from "@/lib/feature-flags/server";
import {
  inferInboundInputKind,
} from "@/lib/parser/inbound";
import { sanitizeParserFilename } from "@/lib/parser/sniff";
import {
  INBOUND_BUCKET,
  assertAccountPath,
} from "@/lib/parser/storage";
import { ParserError } from "@/lib/parser/types";
import { parseMediaUrl } from "@/lib/storage/media-ref";

import { receiptReviewEnabledForAccount } from "./gate";

export interface ReceiptInboundDeps {
  env?: NodeJS.ProcessEnv;
  isEnabled?: FeatureFlagChecker;
  hasFeature?: (accountId: string, featureKey: string) => Promise<boolean>;
  now?: () => Date;
}

export interface MaybeEnqueuePaymentReceiptFromWhatsAppArgs {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  messageId: string;
  mediaUrl: string | null;
  mediaType: string | null;
  filename?: string | null;
  deps?: ReceiptInboundDeps;
}

export interface ReceiptInboundResult {
  enqueued: boolean;
  reason?: string;
  receiptId?: string;
  documentId?: string;
}

function normalizeMime(value: string | null | undefined): string | null {
  if (!value) return null;
  const base = value.split(";")[0].trim().toLowerCase();
  return base || null;
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
  };
  const code = typeof record.code === "string" ? record.code : "";
  const text = `${typeof record.message === "string" ? record.message : ""} ${
    typeof record.details === "string" ? record.details : ""
  }`;
  return code === "23505" || /uq_parser_documents_account_message/i.test(text);
}

function logSafe(payload: Record<string, string | undefined>): void {
  console.warn("[payments receipt inbound]", JSON.stringify(payload));
}

interface PendingRequestRow {
  id?: unknown;
  conversation_id?: unknown;
}

async function findPendingRequest(
  db: SupabaseClient,
  args: {
    accountId: string;
    contactId: string;
    conversationId: string;
    nowIso: string;
  },
): Promise<
  | { ok: true; request: PendingRequestRow | null }
  | { ok: false; code: "lookup_failed" }
> {
  const lookup = async (preferConversation: boolean) => {
    let query = db
      .from("manual_payment_requests")
      .select("id, conversation_id")
      .eq("account_id", args.accountId)
      .eq("contact_id", args.contactId)
      .eq("status", "pending")
      .gt("expires_at", args.nowIso);
    if (preferConversation) {
      query = query.eq("conversation_id", args.conversationId);
    }
    return await query
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
  };

  if (args.conversationId) {
    const preferred = await lookup(true);
    if (preferred.error) return { ok: false, code: "lookup_failed" };
    if (preferred.data) {
      return { ok: true, request: preferred.data as PendingRequestRow };
    }
  }

  const fallback = await lookup(false);
  if (fallback.error) return { ok: false, code: "lookup_failed" };
  return {
    ok: true,
    request: (fallback.data as PendingRequestRow | null) ?? null,
  };
}

export async function maybeEnqueuePaymentReceiptFromWhatsApp(
  args: MaybeEnqueuePaymentReceiptFromWhatsAppArgs,
): Promise<ReceiptInboundResult> {
  const {
    db,
    accountId,
    conversationId,
    contactId,
    messageId,
    mediaUrl,
    mediaType,
    filename,
  } = args;
  const deps = args.deps ?? {};
  const now = deps.now ?? (() => new Date());

  try {
    if (!db || !accountId || !contactId || !messageId) {
      return { enqueued: false, reason: "invalid_args" };
    }

    const available = await receiptReviewEnabledForAccount(
      accountId,
      undefined,
      {
        ...(deps.isEnabled ? { isFlagEnabled: deps.isEnabled } : {}),
        ...(deps.hasFeature ? { hasFeature: deps.hasFeature } : {}),
      },
    );
    if (!available) {
      return { enqueued: false, reason: "unavailable" };
    }

    const ref = parseMediaUrl(mediaUrl);
    const owner = ref?.owner;
    if (
      !ref ||
      ref.bucket !== INBOUND_BUCKET ||
      owner?.kind !== "account" ||
      owner.id !== accountId.toLowerCase()
    ) {
      return { enqueued: false, reason: "invalid_media" };
    }
    try {
      assertAccountPath(ref.path, accountId.toLowerCase());
    } catch (err) {
      if (err instanceof ParserError) {
        return { enqueued: false, reason: "invalid_media" };
      }
      return { enqueued: false, reason: "invalid_media" };
    }

    const inferred = inferInboundInputKind(mediaType, filename);
    if (inferred !== "pdf" && inferred !== "image") {
      return { enqueued: false, reason: "unsupported_type" };
    }
    const inputKind = inferred;

    // Dedupe by internal message id across parser documents (the
    // partial unique index (account_id, message_id) is the
    // authoritative race guard) and pre-existing receipt rows.
    const { data: existingDoc, error: docLookupError } = await db
      .from("parser_documents")
      .select("id")
      .eq("account_id", accountId)
      .eq("message_id", messageId)
      .maybeSingle();
    if (docLookupError) {
      logSafe({ accountId, messageId, code: "dedupe_lookup_failed" });
      return { enqueued: false, reason: "lookup_failed" };
    }
    if (existingDoc) {
      return { enqueued: false, reason: "duplicate" };
    }

    const { data: existingReceipt, error: receiptLookupError } = await db
      .from("manual_payment_receipts")
      .select("id")
      .eq("account_id", accountId)
      .eq("message_id", messageId)
      .maybeSingle();
    if (receiptLookupError) {
      logSafe({ accountId, messageId, code: "dedupe_lookup_failed" });
      return { enqueued: false, reason: "lookup_failed" };
    }
    if (existingReceipt) {
      return { enqueued: false, reason: "duplicate" };
    }

    const nowDate = now();
    const requestResult = await findPendingRequest(db, {
      accountId,
      contactId,
      conversationId,
      nowIso: nowDate.toISOString(),
    });
    if (!requestResult.ok) {
      logSafe({ accountId, messageId, code: "request_lookup_failed" });
      return { enqueued: false, reason: "lookup_failed" };
    }
    const request = requestResult.request;
    const requestId =
      request && typeof request.id === "string" ? request.id : null;
    if (!requestId) {
      return { enqueued: false, reason: "no_pending_request" };
    }

    const docId = randomUUID();
    const receiptId = randomUUID();
    const cleanFilename =
      typeof filename === "string" && filename.trim()
        ? sanitizeParserFilename(filename, `document.${inputKind}`)
        : null;
    const normalizedMime = normalizeMime(mediaType);

    const docRow = {
      id: docId,
      account_id: accountId,
      purpose: "payment_receipt" as const,
      doc_type: null,
      input_kind: inputKind,
      source_channel: "whatsapp_media" as const,
      contact_id: contactId,
      conversation_id: conversationId,
      message_id: messageId,
      payment_request_id: requestId,
      storage_bucket: INBOUND_BUCKET,
      storage_path: ref.path,
      original_filename: cleanFilename,
      declared_mime: normalizedMime,
      detected_mime: null,
      status: "queued" as const,
      size_bytes: 0,
      sha256: null,
      next_attempt_at: nowDate.toISOString(),
    };

    const { error: docInsertError } = await db
      .from("parser_documents")
      .insert(docRow)
      .select("id")
      .maybeSingle();
    if (docInsertError) {
      if (isUniqueViolation(docInsertError)) {
        return { enqueued: false, reason: "duplicate" };
      }
      logSafe({ accountId, messageId, code: "document_insert_failed" });
      return { enqueued: false, reason: "insert_failed" };
    }

    const { error: receiptInsertError } = await db
      .from("manual_payment_receipts")
      .insert({
        id: receiptId,
        account_id: accountId,
        payment_request_id: requestId,
        parser_document_id: docId,
        contact_id: contactId,
        conversation_id: conversationId,
        message_id: messageId,
        status: "processing",
      })
      .select("id")
      .maybeSingle();
    if (receiptInsertError) {
      try {
        await db
          .from("parser_documents")
          .delete()
          .eq("id", docId)
          .eq("account_id", accountId)
          .eq("purpose", "payment_receipt");
      } catch {
        // best-effort cleanup of the orphan parser row
      }
      logSafe({ accountId, messageId, code: "receipt_insert_failed" });
      return { enqueued: false, reason: "receipt_insert_failed" };
    }

    return {
      enqueued: true,
      documentId: docId,
      receiptId,
    };
  } catch {
    logSafe({ accountId, messageId, code: "unexpected_error" });
    return { enqueued: false, reason: "error" };
  }
}
