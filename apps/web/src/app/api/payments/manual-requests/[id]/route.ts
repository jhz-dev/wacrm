// ============================================================
// GET /api/payments/manual-requests/[id] — viewer+ detail.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireManualPaymentsContext } from "@/lib/payments/gate";
import { getManualRequest } from "@/lib/payments/manual-payments";
import { isUuidString } from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.manualRequests.api");

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireManualPaymentsContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-manual-requests-read:${ctx.userId}`,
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
    const result = await getManualRequest(supabaseAdmin(), ctx.accountId, id);
    if (!result.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: "load_failed" },
        { status: 500 },
      );
    }
    if (!result.request) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }
    return NextResponse.json({ request: result.request });
  } catch (err) {
    return toErrorResponse(err);
  }
}
