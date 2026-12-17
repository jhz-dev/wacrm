// ============================================================
// GET /api/payments/receipts/[id] — account-scoped receipt detail.
// viewer+; feature + flag gated. Foreign/unknown ids -> 404.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireReceiptReviewContext } from "@/lib/payments/gate";
import { getReceipt } from "@/lib/payments/receipt-review";
import { isUuidString } from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.receipts.api");

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireReceiptReviewContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-receipts-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuidString(id)) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }
    const result = await getReceipt(supabaseAdmin(), ctx.accountId, id);
    if (!result.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: result.code },
        { status: 500 },
      );
    }
    if (!result.receipt) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }
    return NextResponse.json({ receipt: result.receipt });
  } catch (err) {
    return toErrorResponse(err);
  }
}
