// ============================================================
// POST /api/dian/invoices/[id]/confirm — explicit human confirmation.
//
// Requires body { confirmed: true } and agent+ role. Validates config/
// environment/certificate/profile/items/totals server-side, then calls
// the atomic RPC draft→queued + outbox issue job. NEVER calls the
// provider inside the request.
// ============================================================

import { NextResponse } from "next/server";

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import { confirmInvoiceAndQueue } from "@/lib/dian/invoices";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("issue", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    if (parsed.value.confirmed !== true) {
      return dianCodeResponse("confirmation_required");
    }
    const rawIdempotency = parsed.value.idempotencyKey;
    if (
      rawIdempotency !== undefined &&
      typeof rawIdempotency !== "string"
    ) {
      return dianCodeResponse("invalid_idempotency_key");
    }
    const result = await confirmInvoiceAndQueue(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
      typeof rawIdempotency === "string"
        ? { idempotencyKey: rawIdempotency }
        : {},
    );
    return NextResponse.json(
      { invoice: result.invoice, replayed: result.replayed },
      { status: result.replayed ? 200 : 202 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
