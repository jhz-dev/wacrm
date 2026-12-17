// ============================================================
// /api/parser/documents/[id] — detail, edit and delete.
//
// GET    (viewer+): detail with extracted/validation/lines.
// PATCH  (agent+):  edit extracted/lines/review_note only while
//                   status is needs_review|parsed; recomputes
//                   validation and replaces lines.
// DELETE (admin+):  removes the parser row and its private object
//                   (best-effort); chat-media originals are shared
//                   with the inbox and are not deleted.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  invalidBodyResponse,
  parserErrorResponse,
  parseJsonBody,
  requireParserContext,
  validationErrorResponse,
} from "@/lib/parser/api";
import {
  deleteDocument,
  getDocument,
  parseDocumentPatch,
  updateDocumentExtracted,
} from "@/lib/parser/documents";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("viewer");
    const limited = enforceParserRateLimit("documents-detail", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const result = await getDocument(supabaseAdmin(), ctx.accountId, id);
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({
      document: result.document,
      lines: result.lines,
      file_url: `/api/parser/documents/${id}/file`,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("agent");
    const limited = enforceParserRateLimit("documents-update", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse();
    const parsedPatch = parseDocumentPatch(parsedBody.value);
    if (!parsedPatch.ok) return validationErrorResponse();

    const result = await updateDocumentExtracted(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
      patch: parsedPatch.value,
    });
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({ document: result.document });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("admin");
    const limited = enforceParserRateLimit("documents-delete", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const result = await deleteDocument(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
