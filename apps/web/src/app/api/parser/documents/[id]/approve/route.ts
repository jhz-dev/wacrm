// ============================================================
// POST /api/parser/documents/[id]/approve — human approval.
//
// agent+; only needs_review|parsed → approved. Optional review_note
// (≤1000 chars). Any other status is a 409 conflict; cross-tenant /
// unknown ids are a generic 404.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforceParserRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parserErrorResponse,
  requireParserContext,
  validationErrorResponse,
} from "@/lib/parser/api";
import { approveDocument } from "@/lib/parser/documents";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireParserContext("agent");
    const limited = enforceParserRateLimit("documents-approve", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return parserErrorResponse("not_found");

    const parsedBody = await parseJsonBody(request, { allowEmpty: true });
    if (!parsedBody.ok) return invalidBodyResponse();
    const body = parsedBody.value;

    let note: string | null | undefined;
    const hasNote = Object.prototype.hasOwnProperty.call(body, "review_note");
    const hasNoteCamel = Object.prototype.hasOwnProperty.call(body, "reviewNote");
    const hasNoteShort = Object.prototype.hasOwnProperty.call(body, "note");
    if (hasNote || hasNoteCamel || hasNoteShort) {
      const raw = hasNote
        ? body.review_note
        : hasNoteCamel
          ? body.reviewNote
          : body.note;
      if (raw !== null && typeof raw !== "string") {
        return validationErrorResponse();
      }
      if (typeof raw === "string" && raw.length > 1000) {
        return validationErrorResponse();
      }
      note = raw === null ? null : (raw as string);
    }

    const result = await approveDocument(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
      userId: ctx.userId,
      note,
    });
    if (!result.ok) return parserErrorResponse(result.code);
    return NextResponse.json({ document: result.document });
  } catch (err) {
    return toErrorResponse(err);
  }
}
