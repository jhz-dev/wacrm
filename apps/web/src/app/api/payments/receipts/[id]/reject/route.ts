// ============================================================
// POST /api/payments/receipts/[id]/reject — admin+ human review.
//
// Rejects a receipt (needs_review|failed → rejected) with an optional
// reason/note ≤1000 chars. The payment request stays pending so the
// customer can send another receipt. Confirmed/processing receipts
// conflict with 409.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireReceiptReviewContext } from "@/lib/payments/gate";
import {
  rejectReceipt,
  type RejectReceiptFailureCode,
} from "@/lib/payments/receipt-review";
import { isUuidString } from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.receipts.api");

const FAILURES: Record<
  RejectReceiptFailureCode,
  { status: number; key: string }
> = {
  not_found: { status: 404, key: "notFound" },
  invalid_note: { status: 400, key: "invalidNote" },
  invalid_status: { status: 409, key: "invalidStatus" },
  already_processed: { status: 409, key: "alreadyProcessed" },
  load_failed: { status: 500, key: "loadFailed" },
  save_failed: { status: 500, key: "saveFailed" },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireReceiptReviewContext("admin");
    const rateLimit = checkRateLimit(
      `payments-receipts-write:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuidString(id)) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }

    let body: unknown = {};
    try {
      const text = await request.text();
      body = text.trim() ? JSON.parse(text) : {};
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
    const rawReason =
      body.reason !== undefined
        ? body.reason
        : body.note !== undefined
          ? body.note
          : body.review_note !== undefined
            ? body.review_note
            : body.reviewNote;

    const result = await rejectReceipt({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      userId: ctx.userId,
      id,
      reason: rawReason,
    });
    if (!result.ok) {
      const failure = FAILURES[result.code];
      return NextResponse.json(
        { error: t(failure.key), code: result.code },
        { status: failure.status },
      );
    }
    return NextResponse.json({ receipt: result.receipt });
  } catch (err) {
    return toErrorResponse(err);
  }
}
