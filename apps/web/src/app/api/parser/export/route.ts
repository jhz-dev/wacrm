// ============================================================
// POST /api/parser/export — generate XLSX/CSV export.
//
// agent+; validates format/filters, selects eligible documents from
// the session account, enforces size limits (2000 docs / 10000
// lines), stores the file in the private bucket, inserts parser_exports
// and marks newly exported documents as exported. Responds 201.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parserErrorResponse,
  requireParserContext,
} from "@/lib/parser/api";
import { createExport, parseExportRequest } from "@/lib/parser/export";

export async function POST(request: Request) {
  try {
    const ctx = await requireParserContext("agent");
    const limited = enforceParserRateLimit("export", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse();
    const parsedRequest = parseExportRequest(parsedBody.value);
    if (!parsedRequest.ok) {
      return parserErrorResponse(
        "code" in parsedRequest ? parsedRequest.code : "invalid_filters",
      );
    }

    const result = await createExport(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      parsedRequest.value,
    );
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({ export: result.export }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
