// ============================================================
// GET /api/parser/documents/[id]/file — tenant-safe original proxy.
//
// viewer+; resolves the storage path ONLY from the account-scoped
// parser_documents row (never from query/body), validates the path
// belongs to the session account, downloads with service role and
// streams with no-store/nosniff headers. Cross-tenant/unknown → 404.
// ============================================================

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  parserErrorResponse,
  requireParserContext,
} from "@/lib/parser/api";
import { getDocumentRow } from "@/lib/parser/documents";
import { sniffBytes, sanitizeParserFilename } from "@/lib/parser/sniff";
import {
  INBOUND_BUCKET,
  PARSER_BUCKET,
  assertAccountPath,
  downloadObject,
  type ParserStorageClient,
} from "@/lib/parser/storage";
import { ParserError } from "@/lib/parser/types";
import { STORAGE_MAX_BYTES } from "@/lib/parser/limits";

type Params = { params: Promise<{ id: string }> };

const INLINE_PREFIXES = ["image/", "application/pdf"];

function safeHeaderFilename(raw: string | null | undefined, fallback: string): string {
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
        (segment) =>
          segment === "" || segment === "." || segment === "..",
      )
    ) {
      return null;
    }
    return safe;
  } catch {
    return null;
  }
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("viewer");
    const limited = enforceParserRateLimit("documents-file", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const db = supabaseAdmin();
    const rowResult = await getDocumentRow(db, ctx.accountId, id);
    if (!rowResult.ok) return parserErrorResponse(rowResult.code);
    const doc = rowResult.document;

    if (
      doc.storage_bucket !== PARSER_BUCKET &&
      doc.storage_bucket !== INBOUND_BUCKET
    ) {
      return parserErrorResponse("not_found");
    }
    const safePath = validateMediaPath(doc.storage_path, ctx.accountId);
    if (!safePath) return parserErrorResponse("not_found");

    let bytes: Uint8Array;
    try {
      bytes = await downloadObject(
        db as unknown as ParserStorageClient,
        doc.storage_bucket,
        safePath,
        STORAGE_MAX_BYTES,
      );
    } catch (err) {
      if (err instanceof ParserError) {
        if (err.code === "too_large") return parserErrorResponse("too_large");
        return parserErrorResponse("not_found");
      }
      return parserErrorResponse("storage_error");
    }

    let mime = doc.detected_mime || doc.declared_mime || null;
    try {
      mime = sniffBytes(bytes).mime;
    } catch {
      // fall back to persisted hints for legacy/corrupt blobs
    }
    if (!mime) mime = "application/octet-stream";
    const inline = INLINE_PREFIXES.some((prefix) => mime.startsWith(prefix));
    const fallbackName = `document-${doc.id}`;
    const filename = safeHeaderFilename(doc.original_filename, fallbackName);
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
