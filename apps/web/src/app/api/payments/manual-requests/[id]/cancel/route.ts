// ============================================================
// POST /api/payments/manual-requests/[id]/cancel — admin+, only
// pending requests can be cancelled (conditional transition).
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { requireManualPaymentsContext } from "@/lib/payments/gate";
import { cancelManualRequest } from "@/lib/payments/manual-payments";
import { isUuidString } from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.manualRequests.api");

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireManualPaymentsContext("admin");
    const rateLimit = checkRateLimit(
      `payments-manual-requests-write:${ctx.userId}`,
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
    const result = await cancelManualRequest(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) {
      switch (result.status) {
        case "not_found":
          return NextResponse.json(
            { error: t("notFound"), code: "not_found" },
            { status: 404 },
          );
        case "invalid_status":
          return NextResponse.json(
            { error: t("invalidStatus"), code: "invalid_status" },
            { status: 409 },
          );
        case "load_failed":
          return NextResponse.json(
            { error: t("loadFailed"), code: "load_failed" },
            { status: 500 },
          );
        case "save_failed":
          return NextResponse.json(
            { error: t("saveFailed"), code: "save_failed" },
            { status: 500 },
          );
      }
    }
    return NextResponse.json({ request: result.request });
  } catch (err) {
    return toErrorResponse(err);
  }
}
