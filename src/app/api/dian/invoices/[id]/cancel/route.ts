// ============================================================
// POST /api/dian/invoices/[id]/cancel — agent+ cancel draft only.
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
import { cancelInvoiceDraft } from "@/lib/dian/invoices";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const invoice = await cancelInvoiceDraft(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
    );
    return NextResponse.json({ invoice });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
