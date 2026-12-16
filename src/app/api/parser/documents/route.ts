// ============================================================
// /api/parser/documents — list + web upload.
//
// GET  (viewer+): account-scoped list with filters and pagination.
// POST (agent+): multipart `file` upload. Sniffs bytes server-side,
//      enforces kind limits/quotas/dedupe, stores in the private
//      parser-documents bucket and inserts a queued row. Never runs
//      extraction synchronously — the cron worker drains the queue.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  PARSER_MULTIPART_MAX_BYTES,
  enforceParserRateLimit,
  invalidBodyResponse,
  isUploadedFileLike,
  parserErrorResponse,
  requireParserContext,
} from "@/lib/parser/api";
import {
  createDocumentFromUpload,
  listDocuments,
  parseListDocumentsQuery,
} from "@/lib/parser/documents";
import { STORAGE_MAX_BYTES } from "@/lib/parser/limits";

export async function GET(request: Request) {
  try {
    const ctx = await requireParserContext("viewer");
    const limited = enforceParserRateLimit("documents-list", ctx.userId);
    if (limited) return limited;

    const params = new URL(request.url).searchParams;
    const parsed = parseListDocumentsQuery(params);
    if (!parsed.ok) return invalidBodyResponse();

    const result = await listDocuments(
      supabaseAdmin(),
      ctx.accountId,
      parsed.value,
    );
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({
      documents: result.documents,
      limit: result.limit,
      offset: result.offset,
      next_offset: result.next_offset,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireParserContext("agent");
    const limited = enforceParserRateLimit("upload", ctx.userId);
    if (limited) return limited;

    const contentLength = Number(request.headers.get("content-length") ?? "");
    if (
      Number.isFinite(contentLength) &&
      contentLength > PARSER_MULTIPART_MAX_BYTES
    ) {
      return parserErrorResponse("too_large");
    }

    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return parserErrorResponse("invalid_form");
    }

    const form = await request.formData().catch(() => null);
    if (!form) return parserErrorResponse("invalid_form");
    const file = form.get("file");
    if (!isUploadedFileLike(file)) {
      return parserErrorResponse("missing_file");
    }
    if (file.size === 0) return parserErrorResponse("empty_file");
    if (file.size > STORAGE_MAX_BYTES) {
      return parserErrorResponse("too_large");
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) return parserErrorResponse("empty_file");
    if (bytes.byteLength > STORAGE_MAX_BYTES) {
      return parserErrorResponse("too_large");
    }

    const result = await createDocumentFromUpload(supabaseAdmin(), {
      accountId: ctx.accountId,
      userId: ctx.userId,
      filename: file.name,
      declaredMime: file.type || null,
      bytes,
    });
    if (!result.ok) return parserErrorResponse(result.code);

    if (result.duplicate) {
      return NextResponse.json({
        document: result.document,
        duplicate: true,
      });
    }
    return NextResponse.json(
      { document: result.document },
      { status: 202 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
