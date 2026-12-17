// ============================================================
// POST /api/dian/invoices/[id]/reconcile — admin+ provider lookup job.
// ============================================================

import { NextResponse } from "next/server";

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  requireDianContext,
} from "@/lib/dian/api";
import { requestInvoiceReconcile } from "@/lib/dian/invoices";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const result = await requestInvoiceReconcile(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
    );
    return NextResponse.json(
      { invoice: result.invoice, job_id: result.job.id },
      { status: 202 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
