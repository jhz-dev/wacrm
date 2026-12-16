// ============================================================
// POST /api/dian/invoices/[id]/retry — manual retry of failed invoices.
//
// agent+ for ordinary retryable failures. submission_uncertain requires
// admin+ and enqueues a reconcile lookup first (never a blind issue).
// ============================================================

import { NextResponse } from "next/server";

import { isUuid } from "@/lib/api/v1/pagination";
import { hasMinRole } from "@/lib/auth/roles";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  requireDianContext,
} from "@/lib/dian/api";
import { retryFailedInvoice } from "@/lib/dian/invoices";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const result = await retryFailedInvoice(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
      { isAdmin: hasMinRole(ctx.role, "admin") },
    );
    return NextResponse.json(
      { invoice: result.invoice, mode: result.mode },
      { status: 202 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
