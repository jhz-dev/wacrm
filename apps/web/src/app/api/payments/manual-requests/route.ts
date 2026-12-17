// ============================================================
// /api/payments/manual-requests — manual transfer payment requests.
//
//   GET  — viewer+ lists requests (contact/conversation/status/limit).
//   POST — admin creates + optionally sends instructions to chat.
//
// Idempotent by requestId (UUID): replay returns the existing request
// and instructionsText without resending to WhatsApp.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireManualPaymentsContext } from "@/lib/payments/gate";
import {
  createManualPaymentRequest,
  isManualPaymentStatus,
  listManualRequests,
  type ManualPaymentFailure,
} from "@/lib/payments/manual-payments";
import {
  isUuidString,
  MAX_AMOUNT_CENTS,
  parseManualAmountCents,
  validateManualConcept,
} from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.manualRequests.api");

const FAILURE_RESPONSES: Record<
  ManualPaymentFailure["status"],
  { httpStatus: number; key: string }
> = {
  invalid_amount: { httpStatus: 400, key: "invalidAmount" },
  amount_too_large: { httpStatus: 400, key: "amountTooLarge" },
  invalid_concept: { httpStatus: 400, key: "invalidConcept" },
  invalid_request_id: { httpStatus: 400, key: "invalidRequestId" },
  config_required: { httpStatus: 409, key: "configRequired" },
  contact_not_found: { httpStatus: 404, key: "contactNotFound" },
  deal_not_found: { httpStatus: 404, key: "dealNotFound" },
  conversation_not_found: { httpStatus: 404, key: "conversationNotFound" },
  bank_account_not_found: { httpStatus: 404, key: "bankAccountNotFound" },
  save_failed: { httpStatus: 500, key: "saveFailed" },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function GET(request: Request) {
  try {
    const ctx = await requireManualPaymentsContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-manual-requests-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const params = new URL(request.url).searchParams;
    const contactId = optionalString(params.get("contactId"));
    const conversationId = optionalString(params.get("conversationId"));
    const status = optionalString(params.get("status"));
    if (contactId && !isUuidString(contactId)) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (conversationId && !isUuidString(conversationId)) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (status && !isManualPaymentStatus(status)) {
      return NextResponse.json(
        { error: t("invalidStatus"), code: "invalid_status" },
        { status: 400 },
      );
    }
    const rawLimit = Number.parseInt(params.get("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;

    const result = await listManualRequests(supabaseAdmin(), {
      accountId: ctx.accountId,
      contactId,
      conversationId,
      status: status && isManualPaymentStatus(status) ? status : null,
      limit,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: "load_failed" },
        { status: 500 },
      );
    }
    return NextResponse.json({ requests: result.requests });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireManualPaymentsContext("admin");
    const rateLimit = checkRateLimit(
      `payments-manual-requests-write:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (!isPlainObject(body)) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }

    const contactId = optionalString(body.contactId) ?? "";
    const conversationId = optionalString(body.conversationId);
    const dealId = optionalString(body.dealId);
    const bankAccountId = optionalString(body.bankAccountId);
    const requestId = optionalString(body.requestId);
    const amountCents = parseManualAmountCents(body.amountCents);
    const concept = validateManualConcept(body.concept);

    if (!contactId) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (amountCents === null) {
      return NextResponse.json(
        { error: t("invalidAmount"), code: "invalid_amount" },
        { status: 400 },
      );
    }
    if (amountCents > MAX_AMOUNT_CENTS) {
      return NextResponse.json(
        { error: t("amountTooLarge"), code: "amount_too_large" },
        { status: 400 },
      );
    }
    if (!concept) {
      return NextResponse.json(
        { error: t("invalidConcept"), code: "invalid_concept" },
        { status: 400 },
      );
    }
    if (requestId && !isUuidString(requestId)) {
      return NextResponse.json(
        { error: t("invalidRequestId"), code: "invalid_request_id" },
        { status: 400 },
      );
    }

    const result = await createManualPaymentRequest({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      userId: ctx.userId,
      contactId,
      conversationId,
      dealId,
      bankAccountId,
      amountCents,
      concept,
      requestId,
      sendToChat: true,
    });

    if (result.status === "created" || result.status === "replayed") {
      return NextResponse.json(
        {
          request: result.request,
          sent: result.sent,
          instructionsText: result.instructionsText,
        },
        { status: result.status === "created" ? 201 : 200 },
      );
    }

    const failure = FAILURE_RESPONSES[result.status];
    return NextResponse.json(
      { error: t(failure.key), code: result.status },
      { status: failure.httpStatus },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
