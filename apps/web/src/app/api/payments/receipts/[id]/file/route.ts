// ============================================================
// GET /api/payments/receipts/[id]/file — authenticated original proxy.
//
// viewer+; resolves the receipt + linked parser_documents row only
// within the session account, validates the storage path belongs to
// the account, downloads via service role and streams with
// no-store/nosniff headers. Missing doc/path/file or foreign ids → 404.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireReceiptReviewContext } from "@/lib/payments/gate";
import {
  getReceipt,
  getReceiptParserDocument,
  receiptDocumentMeta,
} from "@/lib/payments/receipt-review";
import { isUuidString } from "@/lib/payments/validation";
import { STORAGE_MAX_BYTES } from "@/lib/parser/limits";
import { sanitizeParserFilename, sniffBytes } from "@/lib/parser/sniff";
import {
  INBOUND_BUCKET,
  PARSER_BUCKET,
  assertAccountPath,
  downloadObject,
  type ParserStorageClient,
} from "@/lib/parser/storage";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.receipts.api");
const INLINE_PREFIXES = ["image/", "application/pdf"];

function safeHeaderFilename(
  raw: string | null | undefined,
  fallback: string,
): string {
  const base = sanitizeParserFilename(raw, fallback);
  const ascii = base
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;]/g, "_")
    .trim();
  return ascii || fallback;
}

function validateMediaPath(path: string, accountId: string): string | null {
  try {
    const safe = assertAccountPath(path, accountId);
    const segments = safe.split("/");
    if (
      segments.length < 2 ||
      segments.some(
        (segment) => segment === "" || segment === "." || segment === "..",
      )
    ) {
      return null;
    }
    return safe;
  } catch {
    return null;
  }
}

function notFound() {
  return NextResponse.json(
    { error: t("notFound"), code: "not_found" },
    { status: 404 },
  );
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireReceiptReviewContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-receipts-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuidString(id)) return notFound();

    const db = supabaseAdmin();
    const receiptResult = await getReceipt(db, ctx.accountId, id);
    if (!receiptResult.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: receiptResult.code },
        { status: 500 },
      );
    }
    const receipt = receiptResult.receipt;
    if (!receipt || !receipt.parserDocumentId) return notFound();

    const docResult = await getReceiptParserDocument(
      db,
      ctx.accountId,
      receipt.parserDocumentId,
    );
    if (!docResult.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: docResult.code },
        { status: 500 },
      );
    }
    const meta = receiptDocumentMeta(docResult.document);
    if (!meta) return notFound();
    if (
      meta.storageBucket !== PARSER_BUCKET &&
      meta.storageBucket !== INBOUND_BUCKET
    ) {
      return notFound();
    }
    const safePath = validateMediaPath(meta.storagePath, ctx.accountId);
    if (!safePath) return notFound();

    let bytes: Uint8Array;
    try {
      bytes = await downloadObject(
        db as unknown as ParserStorageClient,
        meta.storageBucket,
        safePath,
        STORAGE_MAX_BYTES,
      );
    } catch {
      return notFound();
    }

    let mime = meta.detectedMime || meta.declaredMime || null;
    try {
      mime = sniffBytes(bytes).mime;
    } catch {
      // fall back to persisted hints for corrupt/legacy blobs
    }
    if (!mime) mime = "application/octet-stream";
    const inline = INLINE_PREFIXES.some((prefix) => mime.startsWith(prefix));
    const filename = safeHeaderFilename(
      meta.originalFilename,
      `receipt-${receipt.id}`,
    );
    const disposition = `${inline ? "inline" : "attachment"}; filename="${filename}"`;

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Content-Disposition": disposition,
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
