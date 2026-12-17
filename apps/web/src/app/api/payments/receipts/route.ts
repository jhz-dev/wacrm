// ============================================================
// GET /api/payments/receipts — list account receipts for review.
//
// viewer+; gated by payments.receipt_review entitlement AND the
// payments_receipt_review_enabled flag. Filters: status (comma or
// repeated), payment_request_id, contact_id, limit (<=100). Returns
// receipts newest-first with request summary, extracted/match/
// review fields and file availability. Always account-scoped.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireReceiptReviewContext } from "@/lib/payments/gate";
import {
  listReceipts,
  parseReceiptListQuery,
} from "@/lib/payments/receipt-review";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.receipts.api");

export async function GET(request: Request) {
  try {
    const ctx = await requireReceiptReviewContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-receipts-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const parsed = parseReceiptListQuery(new URL(request.url).searchParams);
    if (!parsed.ok) {
      return NextResponse.json(
        {
          error: t(parsed.code === "invalid_status" ? "invalidStatus" : "invalidBody"),
          code: parsed.code,
        },
        { status: 400 },
      );
    }
    const result = await listReceipts(
      supabaseAdmin(),
      ctx.accountId,
      parsed.value,
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: result.code },
        { status: 500 },
      );
    }
    return NextResponse.json({ receipts: result.receipts });
  } catch (err) {
    return toErrorResponse(err);
  }
}
