// ============================================================
// POST /api/parser/documents/[id]/retry — manual retry.
//
// agent+; only failed → queued (resets attempts and clears error/
// lease fields). Other statuses → 409; cross-tenant/unknown → 404.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  parserErrorResponse,
  requireParserContext,
} from "@/lib/parser/api";
import { retryDocument } from "@/lib/parser/documents";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("agent");
    const limited = enforceParserRateLimit("documents-retry", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const result = await retryDocument(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({ document: result.document });
  } catch (err) {
    return toErrorResponse(err);
  }
}
