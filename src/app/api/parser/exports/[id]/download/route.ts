// ============================================================
// GET /api/parser/exports/[id]/download — tenant-scoped export file.
//
// viewer+; looks up parser_exports by id+session account (404 generic
// for unknown/foreign ids), validates the account-scoped storage path,
// downloads with service role and streams as an attachment with
// no-store/nosniff headers. Never exposes a public URL.
// ============================================================

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  parserErrorResponse,
  requireParserContext,
} from "@/lib/parser/api";
import {
  EXPORT_FORMAT_CSV_MIME,
  EXPORT_FORMAT_XLSX_MIME,
  getParserExport,
} from "@/lib/parser/export";
import { sanitizeParserFilename } from "@/lib/parser/sniff";
import {
  PARSER_BUCKET,
  assertAccountPath,
  downloadObject,
  type ParserStorageClient,
} from "@/lib/parser/storage";
import { STORAGE_MAX_BYTES } from "@/lib/parser/limits";

type Params = { params: Promise<{ id: string }> };

function safeAttachmentName(raw: string, fallback: string): string {
  const base = sanitizeParserFilename(raw, fallback);
  const ascii = base
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;]/g, "_")
    .trim();
  return ascii || fallback;
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("viewer");
    const limited = enforceParserRateLimit(
      "exports-download",
      ctx.userId,
    );
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("export_not_found");

    const db = supabaseAdmin();
    const lookup = await getParserExport(db, ctx.accountId, id);
    if (!lookup.ok) return parserErrorResponse(lookup.code);

    let safePath: string;
    try {
      safePath = assertAccountPath(
        lookup.export.storage_path,
        ctx.accountId,
      );
    } catch {
      return parserErrorResponse("export_not_found");
    }

    let bytes: Uint8Array;
    try {
      bytes = await downloadObject(
        db as unknown as ParserStorageClient,
        PARSER_BUCKET,
        safePath,
        STORAGE_MAX_BYTES,
      );
    } catch {
      return parserErrorResponse("export_not_found");
    }

    const contentType =
      lookup.export.format === "xlsx"
        ? EXPORT_FORMAT_XLSX_MIME
        : `${EXPORT_FORMAT_CSV_MIME}; charset=utf-8`;
    const filename = safeAttachmentName(
      lookup.export.file_name,
      `export.${lookup.export.format}`,
    );

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
