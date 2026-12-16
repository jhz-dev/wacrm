// ============================================================
// POST /api/dian/invoices/[id]/credit-note — create a credit note draft
// referencing an accepted invoice. agent+; server-side totals; idempotent
// by idempotencyKey. Subsequent confirm uses the normal
// confirm→issue_credit_note flow.
// ============================================================

import { NextResponse } from "next/server";

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  isPlainObject,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import {
  createCreditNoteDraft,
  type InvoiceDraftItemInput,
} from "@/lib/dian/invoices";
import type { DianWithholdingRates } from "@/lib/dian/types";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const body = parsed.value;

    if (typeof body.reason !== "string") {
      return dianCodeResponse("credit_note_reason_required");
    }
    if (body.items !== undefined && !Array.isArray(body.items)) {
      return dianCodeResponse("items_required");
    }
    if (
      body.issueDate !== undefined &&
      (typeof body.issueDate !== "string" || body.issueDate.length > 32)
    ) {
      return dianCodeResponse("invalid_date");
    }
    if (
      body.notes !== undefined &&
      body.notes !== null &&
      typeof body.notes !== "string"
    ) {
      return dianCodeResponse("invalid_body");
    }
    const withholdingRaw =
      body.withholdingRates !== undefined
        ? body.withholdingRates
        : body.withholding_rates;
    if (
      withholdingRaw !== undefined &&
      withholdingRaw !== null &&
      !isPlainObject(withholdingRaw)
    ) {
      return dianCodeResponse("invalid_totals");
    }
    const idempotencyRaw =
      body.idempotencyKey !== undefined
        ? body.idempotencyKey
        : body.idempotency_key;
    if (typeof idempotencyRaw !== "string") {
      return dianCodeResponse("invalid_idempotency_key");
    }

    const result = await createCreditNoteDraft(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
      {
        reason: body.reason,
        items:
          body.items === undefined
            ? undefined
            : (body.items as InvoiceDraftItemInput[]),
        withholdingRates:
          withholdingRaw === undefined || withholdingRaw === null
            ? undefined
            : (withholdingRaw as DianWithholdingRates),
        idempotencyKey: idempotencyRaw,
        issueDate: typeof body.issueDate === "string" ? body.issueDate : undefined,
        notes:
          body.notes === undefined ? undefined : (body.notes as string | null),
      },
    );
    return NextResponse.json(
      {
        invoice: result.invoice,
        items: result.items,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
