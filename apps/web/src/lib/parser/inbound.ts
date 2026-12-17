// ============================================================
// parser/inbound.ts — best-effort WhatsApp inbound media hook.
//
// Called after the webhook persisted a non-replay message. Only
// enqueues a queued parser row when:
//   - parser_enabled DB flag is on and the account has the parser module,
//   - the message carries a durable chat-media URL owned by the same
//     account (never a Meta proxy URL),
//   - MIME/filename is in the XML/ZIP/PDF/JPEG/PNG/WEBP allowlist,
//   - the internal message id was not enqueued before,
//   - the account is within its monthly quota bucket.
//
// It NEVER downloads media, calls AI, logs document content or throws:
// any failure becomes a no-op so the webhook/reply path is untouched.
// ============================================================

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { parseMediaUrl } from "@/lib/storage/media-ref";
import type { FeatureFlagChecker } from "@/lib/feature-flags/server";

import { countMonthlyUsage } from "./documents";
import {
  isParserAvailable,
  type ParserModuleChecker,
} from "./gate";
import { isWithinParserMonthlyCap } from "./limits";
import { sanitizeParserFilename } from "./sniff";
import { INBOUND_BUCKET, assertAccountPath } from "./storage";
import {
  ParserError,
  type ParserInputKind,
  type ParserSourceChannel,
} from "./types";

const MIME_TO_KIND: Record<string, ParserInputKind> = {
  "application/xml": "xml",
  "text/xml": "xml",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/pdf": "pdf",
  "image/jpeg": "image",
  "image/jpg": "image",
  "image/png": "image",
  "image/webp": "image",
};

const EXT_TO_KIND: Record<string, ParserInputKind> = {
  xml: "xml",
  zip: "zip",
  pdf: "pdf",
  jpg: "image",
  jpeg: "image",
  png: "image",
  webp: "image",
};

const GENERIC_MIMES = new Set([
  "",
  "application/octet-stream",
  "text/plain",
]);

function normalizeMime(value: string | null | undefined): string | null {
  if (!value) return null;
  const base = value.split(";")[0].trim().toLowerCase();
  return base || null;
}

function filenameExtension(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const clean = filename.split(/[\\/]/).pop() ?? "";
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(clean.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Maps an inbound attachment to a supported input kind using the MIME
 * allowlist first and the filename extension only for generic MIMEs
 * (octet-stream / text/plain / absent). Explicit unsupported MIMEs
 * (docx, xlsx, …) are a no-op even if the filename looks like XML.
 */
export function inferInboundInputKind(
  mediaType: string | null | undefined,
  filename: string | null | undefined,
): ParserInputKind | null {
  const mime = normalizeMime(mediaType);
  if (mime && !GENERIC_MIMES.has(mime)) {
    return MIME_TO_KIND[mime] ?? null;
  }
  const ext = filenameExtension(filename);
  if (!ext) return null;
  return EXT_TO_KIND[ext] ?? null;
}

export interface ParserInboundDeps {
  env?: NodeJS.ProcessEnv;
  hasModule?: ParserModuleChecker;
  isEnabled?: FeatureFlagChecker;
  now?: () => Date;
}

export interface MaybeEnqueueParserFromWhatsAppArgs {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  contactId: string;
  messageId: string;
  mediaUrl: string | null;
  mediaType: string | null;
  filename?: string | null;
  caption?: string | null;
  deps?: ParserInboundDeps;
}

export interface ParserInboundResult {
  enqueued: boolean;
  reason?: string;
  documentId?: string;
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const text = `${typeof record.message === "string" ? record.message : ""} ${
    typeof record.details === "string" ? record.details : ""
  }`;
  return code === "23505" || /uq_parser_documents_account_message/i.test(text);
}

function logSafe(payload: Record<string, string | undefined>): void {
  console.warn("[parser inbound]", JSON.stringify(payload));
}

export async function maybeEnqueueParserFromWhatsApp(
  args: MaybeEnqueueParserFromWhatsAppArgs,
): Promise<ParserInboundResult> {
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
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());

  try {
    if (!db || !accountId || !messageId) {
      return { enqueued: false, reason: "invalid_args" };
    }

    const available = await isParserAvailable(accountId, {
      ...(deps.hasModule ? { hasModule: deps.hasModule } : {}),
      ...(deps.isEnabled ? { isEnabled: deps.isEnabled } : {}),
    });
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

    const inputKind = inferInboundInputKind(mediaType, filename);
    if (!inputKind) {
      return { enqueued: false, reason: "unsupported_type" };
    }

    // Pre-check dedupe by internal message id. The partial unique index
    // (account_id, message_id) remains the authoritative race guard.
    const { data: existing, error: existingErr } = await db
      .from("parser_documents")
      .select("id")
      .eq("account_id", accountId)
      .eq("purpose", "parser")
      .eq("message_id", messageId)
      .maybeSingle();
    if (existingErr) {
      logSafe({
        accountId,
        messageId,
        code: "dedupe_lookup_failed",
      });
      return { enqueued: false, reason: "lookup_failed" };
    }
    if (existing) {
      return { enqueued: false, reason: "duplicate" };
    }

    const nowDate = now();
    const usage = await countMonthlyUsage(db, accountId, inputKind, nowDate);
    if (!usage.ok) {
      return { enqueued: false, reason: "quota_failed" };
    }
    if (!isWithinParserMonthlyCap(usage.count, inputKind, env)) {
      return { enqueued: false, reason: "cap_reached" };
    }

    const docId = randomUUID();
    const cleanFilename =
      typeof filename === "string" && filename.trim()
        ? sanitizeParserFilename(filename, `document.${inputKind}`)
        : null;
    const normalizedMime = normalizeMime(mediaType);

    const row = {
      id: docId,
      account_id: accountId,
      source_channel: "whatsapp_media" as ParserSourceChannel,
      input_kind: inputKind,
      status: "queued" as const,
      purpose: "parser" as const,
      contact_id: contactId,
      conversation_id: conversationId,
      message_id: messageId,
      storage_bucket: INBOUND_BUCKET,
      storage_path: ref.path,
      original_filename: cleanFilename,
      declared_mime: normalizedMime,
      detected_mime: null,
      size_bytes: 0,
      sha256: null,
      next_attempt_at: nowDate.toISOString(),
    };

    const { error: insertErr } = await db
      .from("parser_documents")
      .insert(row)
      .select("id")
      .single();
    if (insertErr) {
      if (isUniqueViolation(insertErr)) {
        return { enqueued: false, reason: "duplicate" };
      }
      logSafe({
        accountId,
        messageId,
        code: "insert_failed",
      });
      return { enqueued: false, reason: "insert_failed" };
    }

    return { enqueued: true, documentId: docId };
  } catch {
    logSafe({ accountId, messageId, code: "unexpected_error" });
    return { enqueued: false, reason: "error" };
  }
}
