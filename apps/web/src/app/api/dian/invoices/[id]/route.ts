// ============================================================
// /api/dian/invoices/[id] — detail (viewer+), draft edit (agent+)
// and draft delete (admin+). Cross-tenant/unknown → generic 404.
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
import { getDianConfig } from "@/lib/dian/config";
import { dianDeliveryEmailEnabled } from "@/lib/dian/gate";
import {
  deleteInvoiceDraft,
  getInvoiceDetail,
  updateInvoiceDraft,
  type InvoiceDraftItemInput,
} from "@/lib/dian/invoices";
import type { DianWithholdingRates } from "@/lib/dian/types";

type Params = { params: Promise<{ id: string }> };

function optionalId(
  body: Record<string, unknown>,
  camel: string,
  snake: string,
): string | null | undefined | false {
  const raw = body[camel] !== undefined ? body[camel] : body[snake];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 100) {
    return false;
  }
  return raw.trim();
}

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("viewer");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const db = supabaseAdmin();
    const detail = await getInvoiceDetail(db, ctx.accountId, id);
    if (!detail) return dianCodeResponse("invoice_not_found");
    // Additive config summary for the confirm preview (masked, non-secret
    // fields only). GET /api/dian/config stays admin-only.
    let configSummary: {
      status: string;
      environment: string;
      legalName: string | null;
      nit: string | null;
      dv: string | null;
    } | null = null;
    try {
      const config = await getDianConfig(db, ctx.accountId);
      if (config) {
        configSummary = {
          status: config.status,
          environment: config.environment,
          legalName: config.legalName,
          nit: config.nit,
          dv: config.dv,
        };
      }
    } catch {
      configSummary = null;
    }
    return NextResponse.json({
      ...detail,
      config: configSummary,
      delivery: {
        emailConfigured: await dianDeliveryEmailEnabled({
          userId: ctx.userId,
          accountId: ctx.accountId,
        }),
      },
    });
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const body = parsed.value;

    const contactId = optionalId(body, "contactId", "contact_id");
    const dealId = optionalId(body, "dealId", "deal_id");
    const conversationId = optionalId(
      body,
      "conversationId",
      "conversation_id",
    );
    const paymentLinkId = optionalId(body, "paymentLinkId", "payment_link_id");
    if (
      contactId === false ||
      dealId === false ||
      conversationId === false ||
      paymentLinkId === false
    ) {
      return dianCodeResponse("invalid_body");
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
    if (body.items !== undefined && !Array.isArray(body.items)) {
      return dianCodeResponse("items_required");
    }
    const withholdingRaw =
      body.withholdingRates !== undefined
        ? body.withholdingRates
        : body.withholding_rates;
    if (withholdingRaw !== undefined && withholdingRaw !== null && !isPlainObject(withholdingRaw)) {
      return dianCodeResponse("invalid_totals");
    }

    const result = await updateInvoiceDraft(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      id,
      {
        contactId: contactId === undefined ? undefined : contactId,
        dealId: dealId === undefined ? undefined : dealId,
        conversationId:
          conversationId === undefined ? undefined : conversationId,
        paymentLinkId:
          paymentLinkId === undefined ? undefined : paymentLinkId,
        issueDate: typeof body.issueDate === "string" ? body.issueDate : undefined,
        notes:
          body.notes === undefined
            ? undefined
            : (body.notes as string | null),
        items:
          body.items === undefined
            ? undefined
            : (body.items as InvoiceDraftItemInput[]),
        withholdingRates:
          withholdingRaw === undefined
            ? undefined
            : (withholdingRaw as DianWithholdingRates),
      },
    );
    return NextResponse.json(result);
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    await deleteInvoiceDraft(supabaseAdmin(), ctx.accountId, ctx.userId, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
