// ============================================================
// /api/dian/invoices — list drafts/invoices and create drafts.
//
// GET  (viewer+): account-scoped filters + pagination.
// POST (agent+):  creates a draft with server-recalculated totals
//                 (never trusts client totals) and idempotency key.
// ============================================================

import { NextResponse } from "next/server";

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
  createInvoiceDraft,
  listInvoices,
  type InvoiceDraftItemInput,
  type ListInvoicesFilters,
} from "@/lib/dian/invoices";
import {
  DIAN_DOCUMENT_TYPES,
  DIAN_INVOICE_STATUSES,
  type DianDocumentType,
  type DianInvoiceSource,
  type DianInvoiceStatus,
  type DianWithholdingRates,
} from "@/lib/dian/types";

const STATUS_SET: ReadonlySet<string> = new Set(DIAN_INVOICE_STATUSES);
const DOCUMENT_TYPE_SET: ReadonlySet<string> = new Set(DIAN_DOCUMENT_TYPES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseInvoiceListQuery(
  params: URLSearchParams,
): { ok: true; value: ListInvoicesFilters } | { ok: false } {
  const filters: ListInvoicesFilters = {};
  const statusRaw = params.get("status");
  if (statusRaw !== null && statusRaw.trim() !== "") {
    const statuses = statusRaw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (statuses.length === 0) return { ok: false };
    for (const status of statuses) {
      if (!STATUS_SET.has(status)) return { ok: false };
    }
    filters.status = statuses as DianInvoiceStatus[];
  }
  const documentType = params.get("document_type") ?? params.get("documentType");
  if (documentType !== null && documentType.trim() !== "") {
    const value = documentType.trim();
    if (!DOCUMENT_TYPE_SET.has(value)) return { ok: false };
    filters.documentType = value as DianDocumentType;
  }
  const contactId = params.get("contact_id") ?? params.get("contactId");
  if (contactId !== null && contactId.trim() !== "") {
    if (contactId.length > 100) return { ok: false };
    filters.contactId = contactId.trim();
  }
  const dealId = params.get("deal_id") ?? params.get("dealId");
  if (dealId !== null && dealId.trim() !== "") {
    if (dealId.length > 100) return { ok: false };
    filters.dealId = dealId.trim();
  }
  const from = params.get("from");
  if (from !== null && from.trim() !== "") {
    if (!ISO_DATE_RE.test(from.trim())) return { ok: false };
    filters.from = from.trim();
  }
  const to = params.get("to");
  if (to !== null && to.trim() !== "") {
    if (!ISO_DATE_RE.test(to.trim())) return { ok: false };
    filters.to = to.trim();
  }
  const q = params.get("q");
  if (q !== null && q.trim() !== "") {
    filters.q = q.trim().slice(0, 100);
  }
  const limitRaw = params.get("limit");
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) return { ok: false };
    filters.limit = Math.min(limit, 100);
  }
  const offsetRaw = params.get("offset");
  if (offsetRaw !== null && offsetRaw.trim() !== "") {
    const offset = Number(offsetRaw);
    if (!Number.isInteger(offset) || offset < 0) return { ok: false };
    filters.offset = offset;
  }
  return { ok: true, value: filters };
}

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

export async function GET(request: Request) {
  try {
    const ctx = await requireDianContext("viewer");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const params = new URL(request.url).searchParams;
    const parsed = parseInvoiceListQuery(params);
    if (!parsed.ok) return dianCodeResponse("invalid_filters");
    const result = await listInvoices(
      supabaseAdmin(),
      ctx.accountId,
      parsed.value,
    );
    return NextResponse.json(result);
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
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
    if (
      body.documentType !== undefined &&
      typeof body.documentType !== "string"
    ) {
      return dianCodeResponse("invalid_document_type");
    }
    if (body.items !== undefined && !Array.isArray(body.items)) {
      return dianCodeResponse("invalid_body");
    }
    const items = Array.isArray(body.items)
      ? (body.items as InvoiceDraftItemInput[])
      : [];
    const withholdingRaw =
      body.withholdingRates !== undefined
        ? body.withholdingRates
        : body.withholding_rates;
    if (withholdingRaw !== undefined && !isPlainObject(withholdingRaw)) {
      return dianCodeResponse("invalid_totals");
    }
    const idempotencyRaw =
      body.idempotencyKey !== undefined
        ? body.idempotencyKey
        : body.idempotency_key;
    const sourceRaw =
      body.source !== undefined ? body.source : undefined;
    if (sourceRaw !== undefined && typeof sourceRaw !== "string") {
      return dianCodeResponse("invalid_source");
    }

    const result = await createInvoiceDraft(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      {
        contactId: contactId === undefined ? undefined : contactId,
        dealId: dealId === undefined ? undefined : dealId,
        conversationId:
          conversationId === undefined ? undefined : conversationId,
        paymentLinkId:
          paymentLinkId === undefined ? undefined : paymentLinkId,
        documentType:
          typeof body.documentType === "string"
            ? (body.documentType as DianDocumentType)
            : undefined,
        issueDate: typeof body.issueDate === "string" ? body.issueDate : undefined,
        notes:
          body.notes === undefined
            ? undefined
            : (body.notes as string | null),
        items,
        withholdingRates:
          withholdingRaw === undefined
            ? undefined
            : (withholdingRaw as DianWithholdingRates),
        idempotencyKey: idempotencyRaw as string,
        source:
          sourceRaw === undefined ? undefined : (sourceRaw as DianInvoiceSource),
      },
    );
    return NextResponse.json(
      { invoice: result.invoice, items: result.items },
      { status: result.replayed ? 200 : 201 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
